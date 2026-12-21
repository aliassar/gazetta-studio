/**
 * #1377: a failing or hanging `afterLoad` handler must not make a page
 * or fragment impossible to open. `after*` phases fail open
 * (design-hooks.md): the GET answers with the payload as it was before
 * the failing handler, and the failure is recorded as a `hook-fired`
 * audit event with its outcome.
 *
 * Each test builds a fresh `memoryStorage()` + app (rule 26).
 */
import { describe, expect, it } from 'vitest'
import type { Hono } from 'hono'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { createHistoryAuditProvider } from '../src/audit/index.js'
import { HookRegistry, type AfterLoadHook } from '../src/hooks/index.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { memoryStorage, type MemoryStorage } from './_helpers/memory-storage.js'

const FILES = {
  'pages/home/page.json': JSON.stringify({ route: '/', template: 'page-default', content: { title: 'Home' } }),
  'fragments/header/fragment.json': JSON.stringify({ template: 'header-layout', content: { title: 'Hi' } }),
}

function setup(hooks: HookRegistry): { app: Hono; storage: MemoryStorage } {
  const storage = memoryStorage()
  storage.seed(FILES)
  const targetConfigs = {
    local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true },
  }
  const source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: { name: 'afterload-1377', targets: targetConfigs },
  })
  const app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: '/test-project/templates',
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
    hooks,
    validators: createValidatorRegistry([]),
  }) as unknown as Hono
  return { app, storage }
}

const throwing: AfterLoadHook = async () => {
  throw new Error('probe afterLoad throws')
}
const hanging: AfterLoadHook = () => new Promise(() => {})

async function hookEvents(storage: MemoryStorage, hookName: string) {
  const reader = createHistoryAuditProvider({ storage, instance: 'reader-only' })
  const events = await reader.query!({})
  return events.filter(e => e.action === 'hook-fired' && e.metadata?.hookName === hookName)
}

describe.each([
  { kind: 'page', path: '/api/v1/pages/home', name: 'home' },
  { kind: 'fragment', path: '/api/v1/fragments/header', name: 'header' },
])('GET $kind with a failing afterLoad handler (#1377)', ({ path, name }) => {
  it.each([
    { label: 'throws', handler: throwing, timeout: 5000, outcome: 'hook-cancelled' },
    { label: 'times out', handler: hanging, timeout: 20, outcome: 'timeout' },
  ])('answers 200 when the handler $label and records a hook-fired event', async ({ handler, timeout, outcome }) => {
    const hooks = new HookRegistry()
    hooks.register('afterLoad', handler, { name: 'probe', timeout })
    hooks.seal()
    const { app, storage } = setup(hooks)

    const res = await app.request(path)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { name: string }
    expect(body.name).toBe(name)

    const events = await hookEvents(storage, 'probe')
    expect(events).toHaveLength(1)
    expect(events[0].outcome).toBe(outcome)
    expect(events[0].metadata?.phase).toBe('afterLoad')
  })

  it('keeps the enrichment of handlers that succeed around the failing one', async () => {
    const hooks = new HookRegistry()
    hooks.register('afterLoad', async (_s, p) => ({ ...(p as object), first: true }), { name: 'first', priority: 10 })
    hooks.register('afterLoad', throwing, { name: 'probe', priority: 20 })
    hooks.register('afterLoad', async (_s, p) => ({ ...(p as object), last: true }), { name: 'last', priority: 30 })
    hooks.seal()
    const { app } = setup(hooks)

    const res = await app.request(path)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { first?: boolean; last?: boolean }
    expect(body.first).toBe(true)
    expect(body.last).toBe(true)
  })
})
