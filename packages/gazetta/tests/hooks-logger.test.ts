/**
 * #1382 — the hook context's logger writes structured JSON lines.
 *
 * Without a `log` option, `buildHookContext` used to fall back to a
 * no-op logger, so `after*` failures and a handler's own `ctx.log`
 * output were dropped. Each handler's lines must name the hook, the
 * phase and the source, so two hooks' output can be told apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHookContext, dispatchAfterSave, dispatchBeforeSave, HookRegistry } from '../src/hooks/index.js'
import type { AfterSaveHook, BeforeSaveHook, HookScope, SaveResult } from '../src/hooks/index.js'
import { memoryStorage } from './_helpers/memory-storage.js'

const SCOPE: HookScope = { kind: 'page', name: 'home' }
const RESULT: SaveResult<{ title: string }> = { payload: { title: 'Hi' }, etag: 'abc' }

function ctx() {
  return buildHookContext({
    principal: { id: 'alice', role: 'admin', trustMode: 'none', capabilities: ['*'] },
    storage: memoryStorage(),
    target: 'local',
    requestId: 'req-1382',
    site: { name: 'test' },
  })
}

function parse(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls.map(c => JSON.parse(String(c[0])) as Record<string, unknown>)
}

let errorSpy: ReturnType<typeof vi.spyOn>
let logSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('hook logger (#1382)', () => {
  it('a throwing afterSave handler logs one error line naming the hook, phase and source', async () => {
    const r = new HookRegistry()
    const boom: AfterSaveHook = async () => {
      throw new Error('webhook down')
    }
    r.register('afterSave', boom, { name: 'notify' }, '@example/notify')

    await dispatchAfterSave(r, SCOPE, RESULT, ctx())

    const lines = parse(errorSpy)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      level: 'error',
      module: 'hooks',
      requestId: 'req-1382',
      hookName: 'notify',
      phase: 'afterSave',
      source: '@example/notify',
      err: { name: 'Error', message: 'webhook down' },
    })
    expect(typeof lines[0].timestamp).toBe('string')
  })

  it("a handler's ctx.log.info produces a line carrying its hookName, phase and source", async () => {
    const r = new HookRegistry()
    const chatty: BeforeSaveHook = async (_s, p, c) => {
      c.log.info({ slug: 'home' }, 'slug derived')
      return p
    }
    r.register('beforeSave', chatty, { name: 'auto-slugify' }, 'site-local:auto-slugify')

    await dispatchBeforeSave(r, SCOPE, { title: 'Hi' }, ctx())

    const lines = parse(logSpy)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      level: 'info',
      message: 'slug derived',
      module: 'hook.site-local:auto-slugify',
      requestId: 'req-1382',
      hookName: 'auto-slugify',
      phase: 'beforeSave',
      source: 'site-local:auto-slugify',
      slug: 'home',
    })
  })

  it("two handlers' lines can be told apart, and a handler can't overwrite the reserved fields", async () => {
    const r = new HookRegistry()
    const a: AfterSaveHook = async (_s, _r, c) => {
      c.log.warn({ hookName: 'forged', source: 'forged', requestId: 'forged' }, 'from a')
    }
    const b: AfterSaveHook = async (_s, _r, c) => {
      c.log.info('from b')
    }
    r.register('afterSave', a, { name: 'a' }, 'pkg-a')
    r.register('afterSave', b, { name: 'b' }, 'pkg-b')

    await dispatchAfterSave(r, SCOPE, RESULT, ctx())

    const [warnLine] = parse(errorSpy)
    expect(warnLine).toMatchObject({ level: 'warn', message: 'from a', hookName: 'a', source: 'pkg-a' })
    expect(warnLine.requestId).toBe('req-1382')
    const [infoLine] = parse(logSpy)
    expect(infoLine).toMatchObject({ level: 'info', message: 'from b', hookName: 'b', source: 'pkg-b' })
  })

  it("a beforeSave handler's log call can't cancel the save, even with a value JSON can't write", async () => {
    const reg = new HookRegistry()
    const hook: BeforeSaveHook = async (_s, p, c) => {
      c.log.info({ count: 1n }, 'bigint')
      return p
    }
    reg.register('beforeSave', hook, { name: 'counter' }, 'site-local:counter')
    await expect(dispatchBeforeSave(reg, SCOPE, { title: 'Hi' }, ctx())).resolves.toEqual({ title: 'Hi' })
    const [line] = parse(logSpy)
    expect(line).toMatchObject({ message: 'bigint', hookName: 'counter', count: '[could not be written]' })
  })

  it("a handler's fields can't replace the message, and an Error logs its name and message", async () => {
    const reg = new HookRegistry()
    const hook: AfterSaveHook = async (_s, _r, c) => {
      c.log.error({ message: 'forged', err: new TypeError('boom') }, 'real')
    }
    reg.register('afterSave', hook, { name: 'notify' }, 'site-local:notify')
    await dispatchAfterSave(reg, SCOPE, RESULT, ctx())
    const [line] = parse(errorSpy)
    expect(line).toMatchObject({ message: 'real', err: { name: 'TypeError', message: 'boom' } })
  })
})
