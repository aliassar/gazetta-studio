/**
 * `admin.hooks` contributions are checked when the admin starts (#1380):
 * a bad entry fails boot with a message naming the contribution and
 * the field, instead of registering a handler that never fires or
 * crashing with a bare TypeError.
 */
import { describe, expect, it } from 'vitest'
import { buildHooksRegistry } from '../src/admin-api/index.js'
import { RegistrationAfterInitError, type HookContribution } from '../src/hooks/index.js'

const noop = async (_scope: unknown, payload: unknown) => payload

function build(contributions: unknown, warn: (entry: Record<string, unknown>) => void = () => {}) {
  return buildHooksRegistry({ contributions: contributions as HookContribution[], warn })
}

describe('admin.hooks contribution validation', () => {
  it('fails boot on a misspelled phase, naming the source and the phase', async () => {
    const bad = { source: '@example/slug', hooks: [{ phase: 'beforeSaves', handler: noop }] }
    await expect(build([bad])).rejects.toThrow(/@example\/slug.*"beforeSaves"/)
  })

  it('fails boot when a contribution has no hooks array', async () => {
    await expect(build([{ source: '@example/slug' }])).rejects.toThrow(/@example\/slug.*hooks/)
  })

  it('asks whether the factory was called when an entry is a function', async () => {
    function autoSlugify(): HookContribution {
      return { source: 'auto-slugify', hooks: [] }
    }
    await expect(build([autoSlugify])).rejects.toThrow(/autoSlugify.*did you call the factory/i)
  })

  it('fails boot on an empty source', async () => {
    await expect(build([{ source: '', hooks: [] }])).rejects.toThrow(/source/)
  })

  it('fails boot when a handler is not a function', async () => {
    const bad = { source: '@example/slug', hooks: [{ phase: 'beforeSave', handler: 'nope' }] }
    await expect(build([bad])).rejects.toThrow(/@example\/slug.*handler/)
  })

  it('warns when a review phase that is not fired yet is registered', async () => {
    const warnings: Record<string, unknown>[] = []
    const contribution = { source: '@example/review', hooks: [{ phase: 'beforeApprove', handler: noop }] }
    const registry = await build([contribution], e => warnings.push(e))
    expect(registry.getByPhase('beforeApprove')).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ level: 'warn' })
    expect(String(warnings[0].message)).toMatch(/@example\/review.*"beforeApprove".*not fired yet/)
  })

  it('does not warn for phases that fire', async () => {
    const warnings: Record<string, unknown>[] = []
    const contribution = {
      source: '@example/ok',
      hooks: [
        { phase: 'beforeSave', handler: noop },
        { phase: 'beforePublishRequest', handler: noop },
        { phase: 'afterPublishRequest', handler: noop },
      ],
    }
    await build([contribution], e => warnings.push(e))
    expect(warnings).toEqual([])
  })

  it('late-registration error no longer points at a plugin init()', () => {
    const err = new RegistrationAfterInitError({ source: 's', phase: 'beforeSave' })
    expect(err.message).not.toMatch(/init\(\)/)
    expect(err.message).toMatch(/admin\.hooks/)
  })
})
