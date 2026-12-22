/**
 * Undo and restore on the editing source tell the background validation
 * scanner, so Site health re-checks the restored content (#2038). A restore
 * can bring items back or remove them, so the scanner walks the whole site.
 * A refused or failed undo or restore, a restore that changes nothing, and
 * one on another target (the scanner checks the source only) don't.
 */
import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { historyRoutes } from '../src/admin-api/routes/history.js'
import { createSourceContext, staticSourceResolver } from '../src/admin-api/source-context.js'
import { principalMiddleware } from '../src/admin-api/middleware/principal.js'
import type { AuditEnv } from '../src/admin-api/middleware/audit.js'
import type { AuditContext } from '../src/audit/index.js'
import { createHistoryProvider } from '../src/history-provider.js'
import type { TargetConfig } from '../src/types.js'
import type { RescanCause, ValidationScanner } from '../src/validation/scanner.js'
import { memoryStorage, type MemoryStorage } from './_helpers/memory-storage.js'

const HOME = 'pages/home/page.json'
const page = (title: string) => JSON.stringify({ template: 'page-default', content: { title } })

function mount() {
  const local = memoryStorage()
  const staging = memoryStorage()
  const causes: RescanCause[] = []
  const scanner: ValidationScanner = {
    scanAll: vi.fn(async () => {}),
    rescan: vi.fn(async (cause: RescanCause) => {
      causes.push(cause)
    }),
    allIssues: () => [],
    issuesFor: () => [],
    subscribe: () => () => {},
  }
  const source = createSourceContext({ storage: local, siteDir: '', projectSiteDir: '/test-project' })
  const resolve = staticSourceResolver({ ...source, targetName: 'local' })
  const configs: Record<string, TargetConfig> = {
    local: { storage: local, editable: true, publicStorage: false } as TargetConfig,
    staging: { storage: staging, publicStorage: false } as TargetConfig,
  }
  const app = new Hono<AuditEnv>()
  app.use('/api/*', principalMiddleware())
  app.use('/api/*', async (c, next) => {
    c.set('audit', { strict: false, record: async () => ({ succeeded: 1, failed: 0 }) } as unknown as AuditContext)
    await next()
  })
  const targets = new Map([
    ['local', local],
    ['staging', staging],
  ])
  app.route('/api/v1', historyRoutes(resolve, targets, configs, { scanner }))
  return { app, causes, local, staging }
}

/** Record two save revisions of the home page on `storage`. */
async function seed(storage: MemoryStorage) {
  const history = createHistoryProvider({ storage })
  const r1 = await history.recordRevision({ operation: 'save', items: new Map([[HOME, page('one')]]) })
  const r2 = await history.recordRevision({ operation: 'save', items: new Map([[HOME, page('two')]]) })
  storage.seed({ [HOME]: page('two') })
  return { r1, r2 }
}

const post = (app: Hono<AuditEnv>, path: string) => app.request(`/api/v1${path}`, { method: 'POST' })

describe('history routes notify the validation scanner', () => {
  it('after an undo on the source', async () => {
    const { app, causes, local } = mount()
    await seed(local)
    const res = await post(app, '/history/undo?target=local')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(causes).toEqual([{ kind: 'full' }])
  })

  it('after a restore on the source', async () => {
    const { app, causes, local } = mount()
    const { r1 } = await seed(local)
    const res = await post(app, `/history/restore?target=local&id=${r1.id}`)
    expect(res.status, await res.clone().text()).toBe(200)
    expect(causes).toEqual([{ kind: 'full' }])
  })

  it('not when a restore changes nothing', async () => {
    const { app, causes, local } = mount()
    const { r2 } = await seed(local)
    const res = await post(app, `/history/restore?target=local&id=${r2.id}`)
    expect(res.status, await res.clone().text()).toBe(200)
    expect(causes).toEqual([])
  })

  it('not when undo has nothing to undo', async () => {
    const { app, causes, local } = mount()
    await createHistoryProvider({ storage: local }).recordRevision({
      operation: 'save',
      items: new Map([[HOME, page('one')]]),
    })
    expect((await post(app, '/history/undo?target=local')).status).toBe(409)
    expect(causes).toEqual([])
  })

  it('not when the revision to restore is missing', async () => {
    const { app, causes, local } = mount()
    await seed(local)
    expect((await post(app, '/history/restore?target=local&id=rev-missing')).status).toBe(404)
    expect(causes).toEqual([])
  })

  it('not for undo or restore on another target', async () => {
    const { app, causes, staging } = mount()
    const { r1 } = await seed(staging)
    expect((await post(app, '/history/undo?target=staging')).status).toBe(200)
    expect((await post(app, `/history/restore?target=staging&id=${r1.id}`)).status).toBe(200)
    expect(causes).toEqual([])
  })
})
