/**
 * #1369: the legacy `GAZETTA_TOKEN` guard and the configured trust mode
 * are two checks; a request has to pass both (docs/auth.md, "Composing
 * with the bearer-token guard").
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { Hono } from 'hono'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'
import { fromConnection } from './_helpers/connection.js'

const FROM_PROXY = fromConnection('10.0.0.5')
const USER = { 'X-Forwarded-User': 'alice' }
const BEARER = { Authorization: 'Bearer secret-token' }

function buildApp(): Hono {
  const storage = memoryStorage()
  storage.seed({
    'pages/home/page.json': JSON.stringify({ template: 'page-default', metadata: { title: 'Home' }, components: [] }),
  })
  const targetConfigs = {
    local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true },
  }
  const source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: {
      name: 'test-site',
      targets: targetConfigs,
      admin: { auth: { trust: 'forwarded-user', trustedProxies: ['10.0.0.0/8'] } },
    },
  })
  return createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: starterTemplatesDir,
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
    disableAuditRetentionPruner: true,
  }) as unknown as Hono
}

const savedToken = process.env.GAZETTA_TOKEN
afterEach(() => {
  if (savedToken === undefined) delete process.env.GAZETTA_TOKEN
  else process.env.GAZETTA_TOKEN = savedToken
})

describe('GAZETTA_TOKEN with forwarded-user', () => {
  it('refuses a request carrying only the bearer token', async () => {
    process.env.GAZETTA_TOKEN = 'secret-token'
    const res = await buildApp().request('/api/v1/pages', { headers: BEARER }, FROM_PROXY)
    expect(res.status).toBe(401)
  })

  it('refuses a request carrying only the forwarded identity, as UNAUTHENTICATED without WWW-Authenticate', async () => {
    process.env.GAZETTA_TOKEN = 'secret-token'
    const res = await buildApp().request('/api/v1/pages', { headers: USER }, FROM_PROXY)
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toBeNull()
    expect(((await res.json()) as { code: string }).code).toBe('UNAUTHENTICATED')
  })

  it('accepts a request carrying both', async () => {
    process.env.GAZETTA_TOKEN = 'secret-token'
    const res = await buildApp().request('/api/v1/pages', { headers: { ...USER, ...BEARER } }, FROM_PROXY)
    expect(res.status).toBe(200)
  })

  it('also guards /api/health', async () => {
    process.env.GAZETTA_TOKEN = 'secret-token'
    const app = buildApp()
    expect((await app.request('/api/health', {}, FROM_PROXY)).status).toBe(401)
    expect((await app.request('/api/health', { headers: BEARER }, FROM_PROXY)).status).toBe(200)
  })
})
