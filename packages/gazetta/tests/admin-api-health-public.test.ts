/**
 * `GET /api/health` answers 200 whatever the trust mode or bearer guard
 * think of the request: a user whose sign-in has lapsed must not look
 * offline (design-offline.md, connection detection). Every other
 * `/api/*` route still refuses those requests.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Hono } from 'hono'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'
import { fromConnection } from './_helpers/connection.js'

function buildApp(auth: Record<string, unknown>): Hono {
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
    manifest: { name: 'test-site', targets: targetConfigs, admin: { auth } },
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
// A token in the test process would refuse the requests before the trust checks run.
beforeEach(() => {
  delete process.env.GAZETTA_TOKEN
})
afterEach(() => {
  if (savedToken === undefined) delete process.env.GAZETTA_TOKEN
  else process.env.GAZETTA_TOKEN = savedToken
})

describe('GET /api/health has no auth', () => {
  it('answers 200 under cloudflare-access with an invalid token; other routes 401', async () => {
    const app = buildApp({ trust: 'cloudflare-access', teamDomain: 'acme' })
    const headers = { 'Cf-Access-Jwt-Assertion': 'not-a-jwt', Cookie: 'CF_Authorization=not-a-jwt' }
    const health = await app.request('/api/health', { headers })
    expect(health.status).toBe(200)
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true)
    expect((await app.request('/api/v1/pages', { headers })).status).toBe(401)
  })

  it('answers 200 under forwarded-user from an untrusted connection; other routes 401', async () => {
    const app = buildApp({ trust: 'forwarded-user', trustedProxies: ['10.0.0.0/8'] })
    const outside = fromConnection('203.0.113.9')
    const headers = { 'X-Forwarded-User': 'alice' }
    expect((await app.request('/api/health', { headers }, outside)).status).toBe(200)
    expect((await app.request('/api/v1/pages', { headers }, outside)).status).toBe(401)
  })

  it('answers 200 with GAZETTA_TOKEN set and no Authorization header; other routes 401', async () => {
    process.env.GAZETTA_TOKEN = 'secret-token'
    const app = buildApp({ trust: 'forwarded-user', trustedProxies: ['10.0.0.0/8'] })
    const proxy = fromConnection('10.0.0.5')
    const headers = { 'X-Forwarded-User': 'alice' }
    expect((await app.request('/api/health', { headers }, proxy)).status).toBe(200)
    expect((await app.request('/api/v1/pages', { headers }, proxy)).status).toBe(401)
  })
})
