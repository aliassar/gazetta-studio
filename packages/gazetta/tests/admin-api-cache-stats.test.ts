/**
 * #1400: GET /api/v1/system/cache/stats reported `lastInvalidation.prefix`
 * in the inner provider's wrapped terms (`site:<name>:pages:`), while
 * the invalidation stream and docs/cache.md show the consumer-facing
 * `pages:`. forSite now strips its own prefix in stats().
 *
 * Route test per the issue's acceptance criteria: after a page save,
 * the stats route's `lastInvalidation.prefix` is `pages:`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext, createSourceContextFromRegistry } from '../src/admin-api/source-context.js'
import { createTargetRegistryView } from '../src/targets.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'

describe('GET /api/v1/system/cache/stats (#1400)', { timeout: 30000 }, () => {
  it('reports lastInvalidation.prefix without the internal site prefix after a page save', async () => {
    const storage = memoryStorage()
    storage.seed({
      'pages/home/page.json': JSON.stringify({
        template: 'page-default',
        content: { title: 'Home' },
        components: [],
      }),
    })
    const targetConfigs = {
      local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true },
    }
    const source = createSourceContext({
      storage,
      siteDir: '',
      projectSiteDir: '/test-project',
      manifest: { name: 'test-site', targets: targetConfigs },
    })
    const app = createAdminApp({
      source,
      siteDir: '/test-project',
      templatesDir: starterTemplatesDir,
      targets: new Map([['local', storage]]),
      targetConfigs,
      disableCacheStatsLogger: true,
    })

    const save = await app.request('/api/v1/pages/home', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: { title: 'Changed' } }),
    })
    expect(save.status).toBe(200)

    const res = await app.request('/api/v1/system/cache/stats')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      lastInvalidation?: { prefix: string; at: string; source: string }
    }
    expect(body.lastInvalidation?.prefix).toBe('pages:')
  })
})

describe('periodic cache.stats log (#1375)', { timeout: 30000 }, () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('reports the cache the routes read, when the site sets no cache', async () => {
    const storage = memoryStorage()
    storage.seed({
      'pages/home/page.json': JSON.stringify({ template: 'page-default', content: { title: 'Home' }, components: [] }),
    })
    const targetConfigs = {
      local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true },
    }
    const manifest = { name: 'test-site', targets: targetConfigs }
    // Built the way `gazetta admin` / `gazetta dev` build the boot source.
    const source = createSourceContextFromRegistry({
      registry: createTargetRegistryView(new Map([['local', storage]]), targetConfigs),
      targetName: 'local',
      projectSiteDir: '/test-project',
      manifest,
    })
    const logged: Array<{ module?: string; stats?: { hits: number } }> = []
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      if (typeof line === 'string' && line.includes('"cache.stats"')) logged.push(JSON.parse(line))
    })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const app = createAdminApp({
      source,
      siteDir: '/test-project',
      templatesDir: starterTemplatesDir,
      targets: new Map([['local', storage]]),
      targetConfigs,
      disableAuditRetentionPruner: true,
    })

    expect((await app.request('/api/v1/pages')).status).toBe(200)
    expect((await app.request('/api/v1/pages')).status).toBe(200)
    const route = (await (await app.request('/api/v1/system/cache/stats')).json()) as { hits: number }
    expect(route.hits).toBeGreaterThan(0)

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(logged).toHaveLength(1)
    expect(logged[0].stats?.hits).toBe(route.hits)
  })
})
