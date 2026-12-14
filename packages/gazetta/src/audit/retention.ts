/**
 * Audit retention pruner.
 *
 * Per design-audit.md "Retention": audit retention is configurable
 * independently from content history retention. Two dimensions:
 *
 *   - `events` — max event count kept across all per-instance JSONL
 *     files. When exceeded, oldest events evicted (timestamp-sort
 *     ascending; drop from the head).
 *   - `maxAgeMonths` — max age in months. Events older than the
 *     cutoff evicted regardless of count.
 *
 * Operator sets one or both. When neither set, the pruner is a no-op
 * (audit accumulates indefinitely until storage budget exhausted —
 * operator's choice; documented).
 *
 * # JSONL storage shape
 *
 * Per `HistoryAuditProvider`, events live in
 * `.gazetta/audit/events-{instance-id}.jsonl` — one file per admin
 * instance, appended to only by that instance (read-modify-write).
 *
 * # Pruning across instances (#1366, design-audit.md)
 *
 * An instance's pruner trims its own file at any time. It trims
 * another instance's file only once that file's newest event is
 * more than 7 days old, since a rewrite would race that instance's
 * appends; it reads the file again first and skips it if it changed,
 * and deletes it when the trim leaves no events. Instance ids change
 * on every Cloud Run start or Kubernetes reschedule, so most files
 * belong to stopped instances. A residual window remains between the
 * re-read and the write, for an instance that appends after 7 idle
 * days.
 *
 * # In-process coordination with appends (#1414)
 *
 * Within one process, each rewrite runs as a task in the shared
 * per-file append queue. The own file's task re-reads the file and
 * reapplies the eviction plan, so an append queued since the
 * snapshot survives and an evicted event can't come back.
 *
 * # Returns: PruneResult
 *
 * Diagnostic info for the caller's log + metrics. `eventsKept` and
 * `eventsEvicted` together = total events pre-prune.
 *
 * # SOLID lenses
 *
 *   - SRP: retention only; doesn't construct providers, doesn't
 *     audit pruner-events itself (would create recursion).
 *   - DIP: takes a StorageProvider — works against filesystem, R2,
 *     S3, Azure Blob uniformly.
 */
import type { StorageProvider } from '../types.js'
import { enqueueStorageTask } from './append-queue.js'
import { stateFolderPath } from '../state-folders.js'
import type { AuditEvent } from './types.js'

export interface AuditRetentionConfig {
  /** Max event count kept. When exceeded, oldest evicted. */
  events?: number
  /** Max age in months. Events older than the cutoff evicted. */
  maxAgeMonths?: number | null
}

export interface PruneOptions {
  /**
   * The pruning instance's id: its own `events-{instance}.jsonl` is
   * trimmed at any time. Every other file is trimmed only once idle.
   * Omitted: no file counts as this instance's own.
   */
  instance?: string
}

export interface PruneResult {
  /** Number of events present before pruning. */
  eventsBefore: number
  /** Number of events surviving. */
  eventsKept: number
  /** Number of events evicted. */
  eventsEvicted: number
  /** Files rewritten or deleted (only files with at least one eviction). */
  filesRewritten: number
  /** Files inspected (every events file under .gazetta/audit/). */
  filesInspected: number
}

const AUDIT_DIR = stateFolderPath('audit')

/** Another instance's file is trimmed only when nothing was appended to it for this long. */
export const IDLE_INSTANCE_FILE_MS = 7 * 24 * 60 * 60 * 1000

interface SnapshotFile {
  path: string
  instance: string
  content: string
  events: AuditEvent[]
  rawLineCount: number
}

function parseEvents(content: string): { events: AuditEvent[]; rawLineCount: number } {
  const events: AuditEvent[] = []
  let rawLineCount = 0
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    rawLineCount++
    try {
      events.push(JSON.parse(trimmed) as AuditEvent)
    } catch {
      // Malformed line: counted as raw so a rewrite drops it. Same
      // posture as the reader in HistoryAuditProvider.
    }
  }
  return { events, rawLineCount }
}

/**
 * Walk the audit JSONL files, evict events that violate retention,
 * rewrite each affected file. No-op when retention config has neither
 * `events` nor `maxAgeMonths` set.
 */
export async function pruneAuditEvents(
  storage: StorageProvider,
  config: AuditRetentionConfig,
  opts: PruneOptions = {},
): Promise<PruneResult> {
  const hasEventsCap = config.events !== undefined && config.events !== null
  const hasAgeCap = config.maxAgeMonths !== undefined && config.maxAgeMonths !== null && config.maxAgeMonths > 0
  if (!hasEventsCap && !hasAgeCap) {
    return { eventsBefore: 0, eventsKept: 0, eventsEvicted: 0, filesRewritten: 0, filesInspected: 0 }
  }

  // One boundary for all files; ISO-8601 strings compare in time order.
  const ageCutoff = hasAgeCap ? computeAgeCutoff(config.maxAgeMonths!) : null
  const idleCutoff = new Date(Date.now() - IDLE_INSTANCE_FILE_MS).toISOString()

  let entries: Awaited<ReturnType<StorageProvider['readDir']>>
  try {
    entries = await storage.readDir(AUDIT_DIR)
  } catch {
    return { eventsBefore: 0, eventsKept: 0, eventsEvicted: 0, filesRewritten: 0, filesInspected: 0 }
  }

  // The `events` cap is global (oldest across files evicted), so every
  // file is read before any eviction is decided.
  const files: SnapshotFile[] = []
  for (const entry of entries) {
    if (entry.isDirectory) continue
    if (!entry.name.startsWith('events-') || !entry.name.endsWith('.jsonl')) continue
    const path = `${AUDIT_DIR}/${entry.name}`
    let content: string
    try {
      content = await storage.readFile(path)
    } catch (err) {
      // Deleted between listing and reading (another pruner emptied it).
      // Any other read failure fails the prune, so the runner logs it.
      if (await storage.exists(path)) throw err
      continue
    }
    const instance = entry.name.slice('events-'.length, -'.jsonl'.length)
    files.push({ path, instance, content, ...parseEvents(content) })
  }

  const eventsBefore = files.reduce((sum, f) => sum + f.events.length, 0)

  const ageFilter = (events: AuditEvent[]) =>
    ageCutoff !== null ? events.filter(e => e.timestamp >= ageCutoff) : events

  // Count-cap plan as a key multiset (serialized event -> count), not
  // object identity: the own file's rewrite re-parses the file fresh.
  // Identical events are evicted one copy at a time via the count.
  const evictedKeys = new Map<string, number>()
  if (hasEventsCap) {
    const allSurviving = files.flatMap(f => ageFilter(f.events))
    allSurviving.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    const overflow = allSurviving.length - config.events!
    for (const event of allSurviving.slice(0, Math.max(0, overflow))) {
      const key = evictionKey(event)
      evictedKeys.set(key, (evictedKeys.get(key) ?? 0) + 1)
    }
  }

  let filesRewritten = 0
  let eventsKeptTotal = 0
  for (const file of files) {
    const surviving = applyEvictionPlan(ageFilter(file.events), evictedKeys)
    const own = opts.instance !== undefined && file.instance === opts.instance
    const newest = file.events.reduce<string>((max, e) => (e.timestamp > max ? e.timestamp : max), '')
    // Another instance appends to its file by read-modify-write, which
    // a rewrite here would race (#1366): only files idle for 7 days.
    const idle = newest < idleCutoff
    const unchanged = surviving.length === file.events.length && file.rawLineCount === file.events.length
    if ((!own && !idle) || (unchanged && (own || surviving.length > 0))) {
      eventsKeptTotal += file.events.length
      continue
    }
    let wrote = false
    // Queued with this process's appends to the same file (#1414).
    await enqueueStorageTask(storage, file.path, async () => {
      let freshContent: string
      try {
        freshContent = await storage.readFile(file.path)
      } catch {
        return
      }
      if (own) {
        // Reapply the plan to a fresh parse, so appends queued since the
        // snapshot survive and evicted events can't come back.
        const fresh = parseEvents(freshContent)
        const freshSurviving = applyEvictionPlan(ageFilter(fresh.events), evictedKeys)
        if (freshSurviving.length === fresh.events.length && fresh.rawLineCount === fresh.events.length) return
        const rewritten = freshSurviving.map(e => JSON.stringify(e)).join('\n')
        await storage.writeFile(file.path, rewritten ? rewritten + '\n' : '')
      } else {
        // Its instance woke up and appended: leave the file to it.
        if (freshContent !== file.content) return
        if (surviving.length === 0) {
          await storage.rm(file.path)
        } else {
          await storage.writeFile(file.path, surviving.map(e => JSON.stringify(e)).join('\n') + '\n')
        }
      }
      wrote = true
    })
    if (wrote) filesRewritten++
    eventsKeptTotal += wrote ? surviving.length : file.events.length
  }

  return {
    eventsBefore,
    eventsKept: eventsKeptTotal,
    eventsEvicted: eventsBefore - eventsKeptTotal,
    filesRewritten,
    filesInspected: files.length,
  }
}

/**
 * Stable identity for one event across two parses of the same file.
 * The eviction plan is computed from the snapshot parse and applied
 * to the fresh re-parse inside the queued rewrite; JSON.stringify of
 * the parsed object is deterministic for identical input bytes.
 */
function evictionKey(event: AuditEvent): string {
  return JSON.stringify(event)
}

/**
 * Apply the eviction plan to a fresh event list. Clones the multiset
 * so the plan survives both the snapshot metrics pass and each
 * per-file rewrite task.
 */
function applyEvictionPlan(events: AuditEvent[], plan: Map<string, number>): AuditEvent[] {
  if (plan.size === 0) return events
  const remaining = new Map(plan)
  return events.filter(event => {
    const key = evictionKey(event)
    const n = remaining.get(key) ?? 0
    if (n === 0) return true
    remaining.set(key, n - 1)
    return false
  })
}

/**
 * Subtract `months` calendar months from `now` and return the ISO
 * timestamp boundary. Events with `timestamp >= cutoff` are kept;
 * older events evicted.
 *
 * Uses Date.setMonth so leap years and variable-length months are
 * handled correctly (3 months back from 2026-05-31 is 2026-02-28,
 * not 2026-02-31).
 */
function computeAgeCutoff(months: number): string {
  const cutoff = new Date()
  cutoff.setMonth(cutoff.getMonth() - months)
  return cutoff.toISOString()
}
