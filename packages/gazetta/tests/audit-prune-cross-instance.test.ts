/**
 * Issue #1366: each instance's pruner trims its own events file, and
 * another instance's file only once its newest event is more than 7
 * days old (design-audit.md, "Pruning across instances").
 *
 * Two instances are simulated as two storage objects over the same
 * underlying data, so the in-process append queue doesn't serialize
 * them, as it wouldn't across processes.
 */
import { describe, expect, it } from 'vitest'
import { memoryStorage, type MemoryStorage } from './_helpers/memory-storage.js'
import { createHistoryAuditProvider, type AuditEvent } from '../src/audit/index.js'
import { pruneAuditEvents } from '../src/audit/retention.js'
import type { StorageProvider } from '../src/types.js'

const DAY = 24 * 60 * 60 * 1000

function event(timestamp: string): AuditEvent {
  return {
    timestamp,
    actor: { id: 'alice', role: 'admin', trustMode: 'none' },
    action: 'save',
    outcome: 'success',
    scope: { kind: 'page', name: 'home' },
  }
}

function daysAgo(days: number, ms = 0): string {
  return new Date(Date.now() - days * DAY + ms).toISOString()
}

function jsonl(events: AuditEvent[]): string {
  return events.map(e => JSON.stringify(e)).join('\n') + '\n'
}

const pathOf = (instance: string) => `.gazetta/audit/events-${instance}.jsonl`

async function timestamps(storage: StorageProvider, instance: string): Promise<string[]> {
  const content = await storage.readFile(pathOf(instance))
  return content
    .split('\n')
    .filter(l => l.trim())
    .map(l => (JSON.parse(l) as AuditEvent).timestamp)
}

/** A second view of the same storage: a separate "process" for the queue. */
function otherProcess(storage: MemoryStorage): StorageProvider {
  return { ...storage }
}

describe('pruneAuditEvents across instances (#1366)', () => {
  it("doesn't lose an append by a busy instance whose file another pruner reads", async () => {
    const storage = memoryStorage()
    const busy = [0, 1, 2].map(i => event(daysAgo(1, i)))
    storage.seed({ [pathOf('A')]: jsonl([event(daysAgo(2))]), [pathOf('B')]: jsonl(busy) })

    // Instance A's pruner: hold its second read of B's file until B has appended.
    let readsOfB = 0
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    const prunerStorage: StorageProvider = {
      ...storage,
      async readFile(p: string) {
        const content = await storage.readFile(p)
        if (p === pathOf('B') && ++readsOfB === 2) await gate
        return content
      },
    }
    const providerB = createHistoryAuditProvider({ storage: otherProcess(storage), instance: 'B' })

    const prune = pruneAuditEvents(prunerStorage, { events: 2 }, { instance: 'A' })
    await new Promise(r => setTimeout(r, 10))
    const appended = daysAgo(0)
    await providerB.record(event(appended))
    release()
    await prune

    expect(await timestamps(storage, 'B')).toContain(appended)
  })

  it("trims an idle instance's file to both caps", async () => {
    const storage = memoryStorage()
    const [d200, d30, d20, d10] = [200, 30, 20, 10].map(d => daysAgo(d))
    storage.seed({
      [pathOf('A')]: jsonl([event(daysAgo(1))]),
      [pathOf('B')]: jsonl([d200, d30, d20, d10].map(event)),
    })
    await pruneAuditEvents(storage, { maxAgeMonths: 3, events: 3 }, { instance: 'A' })
    // Age drops the 200-day event; the count cap (3 across files) drops the 30-day one.
    expect(await timestamps(storage, 'B')).toEqual([d20, d10])
    expect(await timestamps(storage, 'A')).toHaveLength(1)
  })

  it("deletes an idle instance's file when the trim empties it", async () => {
    const storage = memoryStorage()
    storage.seed({ [pathOf('A')]: jsonl([event(daysAgo(1))]), [pathOf('B')]: jsonl([event(daysAgo(200))]) })
    await pruneAuditEvents(storage, { maxAgeMonths: 3 }, { instance: 'A' })
    expect(storage.dump().has(pathOf('B'))).toBe(false)
    expect(storage.dump().has(pathOf('A'))).toBe(true)
  })

  it("skips an idle instance's file that changed between the read and the re-read", async () => {
    const storage = memoryStorage()
    const old = [event(daysAgo(200)), event(daysAgo(30))]
    storage.seed({ [pathOf('A')]: jsonl([event(daysAgo(1))]), [pathOf('B')]: jsonl(old) })
    const appended = daysAgo(0)
    let readsOfB = 0
    const prunerStorage: StorageProvider = {
      ...storage,
      async readFile(p: string) {
        const content = await storage.readFile(p)
        if (p === pathOf('B') && ++readsOfB === 1) {
          // B wakes up and appends right after the pruner's snapshot read.
          await storage.writeFile(p, content + JSON.stringify(event(appended)) + '\n')
        }
        return content
      },
    }
    await pruneAuditEvents(prunerStorage, { maxAgeMonths: 3 }, { instance: 'A' })
    const left = await timestamps(storage, 'B')
    expect(left).toContain(appended)
    expect(left).toHaveLength(3)
  })

  it('a query and a prune succeed when a listed events file disappears before it is read', async () => {
    const storage = memoryStorage()
    storage.seed({ [pathOf('A')]: jsonl([event(daysAgo(1))]) })
    const vanishing: StorageProvider = {
      ...storage,
      async readDir(p: string) {
        const entries = await storage.readDir(p)
        return [...entries, { name: 'events-gone.jsonl', isDirectory: false }]
      },
    }
    const provider = createHistoryAuditProvider({ storage: vanishing, instance: 'A' })
    expect(await provider.query({})).toHaveLength(1)
    await expect(pruneAuditEvents(vanishing, { events: 10 }, { instance: 'A' })).resolves.toMatchObject({
      eventsBefore: 1,
    })
  })

  it('a query and a prune fail when an events file that still exists cannot be read', async () => {
    const storage = memoryStorage()
    storage.seed({ [pathOf('A')]: jsonl([event(daysAgo(1))]), [pathOf('B')]: jsonl([event(daysAgo(1))]) })
    const failing: StorageProvider = {
      ...storage,
      async readFile(p: string) {
        if (p === pathOf('B')) throw new Error('storage unavailable')
        return storage.readFile(p)
      },
    }
    const provider = createHistoryAuditProvider({ storage: failing, instance: 'A' })
    await expect(provider.query({})).rejects.toThrow('storage unavailable')
    await expect(pruneAuditEvents(failing, { events: 10 }, { instance: 'A' })).rejects.toThrow('storage unavailable')
  })
})
