/**
 * Structured JSON logger for the hook context (design-logging.md).
 *
 * One line per call: `timestamp`, `level`, `module` (default `hooks`),
 * `message`, the caller's fields (an `Error` as `{ name, message }`),
 * then the bound fields. A call never throws. Bound fields
 * are written last so a hook can't overwrite `requestId` in its own
 * lines; `withLogBindings` does the same for `hookName`, `phase`,
 * `source` and the per-hook `module`. `debug` lines are dropped:
 * production's minimum level is `info` and there is no level config yet.
 */
import type { HookLogger } from './types.js'

type Level = 'debug' | 'info' | 'warn' | 'error'

export interface HookLogEntry {
  timestamp: string
  level: Level
  module: string
  message: string
  [key: string]: unknown
}

export interface CreateHookLoggerOptions {
  /** Fields added to every line, written after the caller's. */
  bindings?: Record<string, unknown>
  /** Defaults to one JSON line on stdout (info) or stderr (warn, error). */
  sink?: (entry: HookLogEntry) => void
}

export function createHookLogger(opts: CreateHookLoggerOptions = {}): HookLogger {
  const sink = opts.sink ?? defaultSink
  const bindings = opts.bindings ?? {}
  const emit =
    (level: Level) =>
    (obj: object | string, msg?: string): void => {
      if (level === 'debug') return
      // A line's own timestamp, level and message always come from the logger.
      const {
        timestamp: _t,
        level: _l,
        message: _m,
        ...fields
      } = (typeof obj === 'string' ? {} : obj) as Record<string, unknown>
      const message = typeof obj === 'string' ? obj : (msg ?? '')
      const timestamp = new Date().toISOString()
      // A log call must never fail the hook that made it: a value
      // JSON can't write (a BigInt, a cycle) or a failing sink would
      // otherwise cancel the save or publish the hook runs in.
      try {
        sink({ timestamp, level, module: 'hooks', message, ...plain(fields), ...bindings } as HookLogEntry)
      } catch {
        try {
          sink({ timestamp, level, module: 'hooks', message, ...writable(fields), ...bindings } as HookLogEntry)
        } catch {
          // Nothing left to write to.
        }
      }
    }
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') }
}

/**
 * Wrap any `HookLogger` so each line also carries `bindings`, written
 * after the caller's fields. Used to give each hook handler a logger
 * that names it, whatever logger the context was built with.
 */
export function withLogBindings(log: HookLogger, bindings: Record<string, unknown>): HookLogger {
  const wrap =
    (fn: HookLogger['info']) =>
    (obj: object | string, msg?: string): void => {
      if (typeof obj === 'string') fn({ ...bindings }, obj)
      else fn({ ...obj, ...bindings }, msg)
    }
  return { debug: wrap(log.debug), info: wrap(log.info), warn: wrap(log.warn), error: wrap(log.error) }
}

/** Errors become `{ name, message }` (design-logging.md); JSON would write them as `{}`. */
function plain(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    out[key] = value instanceof Error ? { name: value.name, message: value.message } : value
  }
  return out
}

/** Fields JSON can write, with each one it can't replaced by a note. */
function writable(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(plain(fields))) {
    try {
      JSON.stringify(value)
      out[key] = value
    } catch {
      out[key] = '[could not be written]'
    }
  }
  return out
}

function defaultSink(entry: HookLogEntry): void {
  const line = JSON.stringify(entry)
  if (entry.level === 'warn' || entry.level === 'error') console.error(line)
  else console.log(line)
}
