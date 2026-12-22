/**
 * Boot-time check of `admin.hooks` (#1380). The config schema accepts
 * an opaque array, so this is where a bad contribution is caught.
 */
import { HookContributionError } from './errors.js'
import type { HookContribution } from './contribution.js'
import type { HookPhase } from './types.js'

export const HOOK_PHASES = [
  'beforeSave',
  'afterSave',
  'afterLoad',
  'beforePublish',
  'afterPublish',
  'beforeUpload',
  'afterUpload',
  'beforeSubmitForReview',
  'afterSubmitForReview',
  'beforeApprove',
  'afterApprove',
  'beforeReject',
  'afterReject',
  'beforePublishRequest',
  'afterPublishRequest',
  'beforePublishApprove',
  'afterPublishApprove',
] as const satisfies readonly HookPhase[]

// Fails to compile when HookPhase gains a phase this list lacks.
const _everyPhaseListed: Exclude<HookPhase, (typeof HOOK_PHASES)[number]> extends never ? true : never = true
void _everyPhaseListed

/** Phases no code path dispatches yet; registering one is legal but inert. */
const UNFIRED_PHASES: ReadonlySet<HookPhase> = new Set<HookPhase>([
  'beforeSubmitForReview',
  'afterSubmitForReview',
  'beforeApprove',
  'afterApprove',
  'beforeReject',
  'afterReject',
  'beforePublishApprove',
  'afterPublishApprove',
])

const PHASE_SET: ReadonlySet<string> = new Set(HOOK_PHASES)

export type HookWarnSink = (entry: Record<string, unknown>) => void

export const defaultHookWarnSink: HookWarnSink = entry => console.warn(JSON.stringify(entry))

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'string') return JSON.stringify(value)
  return typeof value
}

/**
 * Throws `HookContributionError` on the first invalid contribution or
 * entry; warns through `warn` for each entry on an unfired phase.
 */
export function validateHookContributions(
  contributions: unknown,
  warn: HookWarnSink = defaultHookWarnSink,
): ReadonlyArray<HookContribution> {
  if (!Array.isArray(contributions)) {
    throw new HookContributionError(`admin.hooks must be an array of contributions, got ${describe(contributions)}.`)
  }
  contributions.forEach((contribution: unknown, index) => {
    const at = `admin.hooks[${index}]`
    if (typeof contribution === 'function') {
      const name = contribution.name || 'a function'
      throw new HookContributionError(
        `${at} is ${name === 'a function' ? name : `the function ${name}`}, not a contribution. Did you call the factory? Write ${name === 'a function' ? 'factory()' : `${name}()`} instead of ${name === 'a function' ? 'factory' : name}.`,
      )
    }
    if (typeof contribution !== 'object' || contribution === null || Array.isArray(contribution)) {
      throw new HookContributionError(`${at} must be a contribution object, got ${describe(contribution)}.`)
    }
    const { source, hooks } = contribution as { source?: unknown; hooks?: unknown }
    if (typeof source !== 'string' || source.trim() === '') {
      throw new HookContributionError(`${at}: "source" must be a non-empty string, got ${describe(source)}.`)
    }
    const label = `${at} ("${source}")`
    if (!Array.isArray(hooks)) {
      throw new HookContributionError(`${label}: "hooks" must be an array of entries, got ${describe(hooks)}.`)
    }
    hooks.forEach((entry: unknown, i) => {
      const entryAt = `${label} hooks[${i}]`
      if (typeof entry !== 'object' || entry === null) {
        throw new HookContributionError(
          `${entryAt} must be an object with "phase" and "handler", got ${describe(entry)}.`,
        )
      }
      const { phase, handler } = entry as { phase?: unknown; handler?: unknown }
      if (typeof phase !== 'string' || !PHASE_SET.has(phase)) {
        throw new HookContributionError(
          `${entryAt}: unknown phase ${describe(phase)}. Expected one of: ${HOOK_PHASES.join(', ')}.`,
        )
      }
      if (typeof handler !== 'function') {
        throw new HookContributionError(`${entryAt}: "handler" must be a function, got ${describe(handler)}.`)
      }
      if (UNFIRED_PHASES.has(phase as HookPhase)) {
        warn({
          timestamp: new Date().toISOString(),
          level: 'warn',
          module: 'admin-api.hooks',
          source,
          phase,
          message: `${label} registers a "${phase}" handler, but that phase is not fired yet; it won't run.`,
        })
      }
    })
  })
  return contributions as ReadonlyArray<HookContribution>
}
