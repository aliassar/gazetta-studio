/**
 * #1192: denied admin requests (401 and 403) were not recorded in the
 * audit log. design-audit.md "Recording scope (v1)" records denied
 * WRITE attempts (`forbidden` / `unauthenticated` for save, publish,
 * delete, restore); `requireCapability` returned its 401/403 without
 * recording anything, and docs/audit.md told operators the events
 * exist ("which editor tried to publish to prod last Friday?").
 *
 * These tests pin the middleware-level recording through
 * createAdminApp + GET /api/v1/audit (the forensic surface operators
 * use), per #1192's acceptance criteria:
 *
 *   - editor deleting a page: 403 + one event
 *     { action: 'delete', outcome: 'forbidden', scope: page scope,
 *       metadata.missingCapabilities: ['delete:pages'] } with the
 *     editor as actor
 *   - viewer publishing: 403 + { action: 'publish', outcome:
 *     'forbidden' }
 *   - anonymous save: 401 + outcome 'unauthenticated'
 *   - denied read (editor querying the audit log): records NOTHING
 *     (reads are out of v1's recording scope)
 *
 * Strategy mirrors auth-integration.test.ts and the publish-gate
 * tests: real createAdminApp with forwarded-user auth; editor is the
 * default role, groups map to admin/viewer.
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { Hono } from 'hono'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { memoryStorage, type MemoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'
import type { Principal } from '../src/auth/index.js'
import { requireCapability } from '../src/admin-api/middleware/capability.js'
import { fromConnection } from './_helpers/connection.js'

/** Requests arrive from the trusted proxy. */
const FROM_PROXY = fromConnection('10.0.0.5')

const EDITOR_HEADERS = {
  'X-Forwarded-User': 'alice',
}
const VIEWER_HEADERS = {
  'X-Forwarded-User': 'carol',
  'X-Forwarded-Groups': 'viewers',
}
const ADMIN_HEADERS = {
  'X-Forwarded-User': 'bob',
  'X-Forwarded-Groups': 'admins',
}

const FORWARDED_USER_AUTH = {
  trust: 'forwarded-user',
  trustedProxies: ['10.0.0.0/8'],
  roleMapping: {
    claim: 'groups',
    map: { admins: 'admin', viewers: 'viewer' },
    defaultRole: 'editor',
  },
}

function buildApp(
  auth: Record<string, unknown> = FORWARDED_USER_AUTH,
  audit?: Record<string, unknown>,
): { app: Hono; sourceStorage: MemoryStorage } {
  const sourceStorage = memoryStorage()
  sourceStorage.seed({
    'pages/home/page.json': JSON.stringify({
      template: 'page-default',
      metadata: { title: 'Home' },
      components: [],
    }),
  })
  const targetConfigs = {
    local: { storage: sourceStorage, type: 'esi' as const, environment: 'local' as const, editable: true },
  }
  const source = createSourceContext({
    storage: sourceStorage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: {
      name: 'test-site',
      targets: targetConfigs,
      admin: { auth, ...(audit ? { audit } : {}) },
    },
  })
  const app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: starterTemplatesDir,
    targets: new Map([['local', sourceStorage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
  })
  return { app, sourceStorage }
}

async function auditLog(app: Hono): Promise<Array<Record<string, unknown>>> {
  const res = await app.request('/api/v1/audit', { headers: ADMIN_HEADERS }, FROM_PROXY)
  expect(res.status).toBe(200)
  const body = (await res.json()) as { events: Array<Record<string, unknown>> }
  return body.events
}

describe('capability denial audit records (#1192)', { timeout: 30000 }, () => {
  let app: Hono
  beforeEach(() => {
    ;({ app } = buildApp())
  })

  it('records one forbidden delete event with page scope and the editor as actor', async () => {
    const res = await app.request('/api/v1/pages/home', { method: 'DELETE', headers: EDITOR_HEADERS }, FROM_PROXY)
    expect(res.status).toBe(403)

    const events = await auditLog(app)
    const denied = events.filter(e => e.action === 'delete' && e.outcome === 'forbidden')
    expect(denied).toHaveLength(1)
    expect(denied[0].scope).toEqual({ kind: 'page', name: 'home' })
    expect((denied[0].metadata as Record<string, unknown>).missingCapabilities).toEqual(['delete:pages'])
    expect((denied[0].actor as Record<string, unknown>).id).toBe('alice')
  })

  it('keeps item scope when the app is mounted under a path prefix', async () => {
    // The CLI serves the CMS at /admin (cli/index.ts `app.route('/admin',
    // cmsApp)`), so c.req.path arrives as /admin/api/v1/pages/home. Pin the
    // item scope against that production mount shape.
    const outer = new Hono()
    outer.route('/admin', app)
    const res = await outer.request(
      '/admin/api/v1/pages/home',
      { method: 'DELETE', headers: EDITOR_HEADERS },
      FROM_PROXY,
    )
    expect(res.status).toBe(403)

    const auditRes = await outer.request('/admin/api/v1/audit', { headers: ADMIN_HEADERS }, FROM_PROXY)
    expect(auditRes.status).toBe(200)
    const body = (await auditRes.json()) as { events: Array<Record<string, unknown>> }
    const denied = body.events.filter(e => e.action === 'delete' && e.outcome === 'forbidden')
    expect(denied).toHaveLength(1)
    expect(denied[0].scope).toEqual({ kind: 'page', name: 'home' })
  })

  it('records a forbidden publish event for a viewer', async () => {
    const res = await app.request(
      '/api/v1/publish',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...VIEWER_HEADERS },
        body: JSON.stringify({ items: ['pages/home'], targets: ['local'] }),
      },
      FROM_PROXY,
    )
    expect(res.status).toBe(403)

    const events = await auditLog(app)
    const denied = events.filter(e => e.action === 'publish' && e.outcome === 'forbidden')
    expect(denied).toHaveLength(1)
    expect((denied[0].metadata as Record<string, unknown>).missingCapabilities).toEqual(['publish:non-production'])
  })

  it('records an unauthenticated event for an anonymous save attempt', async () => {
    const res = await app.request(
      '/api/v1/pages/home',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: { title: 'Hi' } }),
      },
      FROM_PROXY,
    )
    expect(res.status).toBe(401)

    const events = await auditLog(app)
    const denied = events.filter(e => e.action === 'save' && e.outcome === 'unauthenticated')
    expect(denied).toHaveLength(1)
    expect(denied[0].scope).toEqual({ kind: 'page', name: 'home' })
  })

  it('still denies when requireCapability is wired without auditMiddleware', async () => {
    // Consumers (and the mutation-coverage harnesses) can wire
    // requireCapability without auditMiddleware; the denial response
    // must not depend on the audit context being present.
    const bare = new Hono<{ Variables: { principal: Principal } }>()
    bare.use('/api/*', async (c, next) => {
      c.set('principal', {
        id: 'alice',
        role: 'editor',
        capabilities: ['read:*', 'edit:*', 'publish:non-production', 'review:submit'],
      })
      await next()
    })
    bare.delete('/api/v1/pages/:name', requireCapability('delete:pages'), c => c.json({ ok: true }))

    const res = await bare.request('/api/v1/pages/home', { method: 'DELETE' })
    expect(res.status).toBe(403)
  })

  it('records nothing for a denied read', async () => {
    const res = await app.request('/api/v1/audit', { headers: EDITOR_HEADERS }, FROM_PROXY)
    expect(res.status).toBe(403)

    const events = await auditLog(app)
    expect(events.filter(e => e.outcome === 'forbidden' || e.outcome === 'unauthenticated')).toHaveLength(0)
  })
})

const RAW_SOURCE_IP = { provider: 'history', recordSourceIp: 'raw' }

/** The events the history provider stored, read straight from storage. */
function storedEvents(storage: MemoryStorage): Array<Record<string, unknown>> {
  return [...storage.dump()]
    .filter(([k]) => k.startsWith('.gazetta/audit/'))
    .flatMap(([, v]) => Buffer.from(v).toString().split('\n').filter(Boolean))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

/** An anonymous save, sent straight to the admin from 203.0.113.7. */
function anonymousSave(app: Hono, headers: Record<string, string>) {
  return app.request(
    '/api/v1/pages/home',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ content: { title: 'Hi' } }),
    },
    fromConnection('203.0.113.7'),
  )
}

describe('an anonymous request records the connection address (#1904)', { timeout: 30000 }, () => {
  // No identity provider accepted these requests, so the sender may
  // have written the forwarding headers: the row records the connection.
  it('ignores a forged Cf-Connecting-IP on cloudflare-access', async () => {
    const { app, sourceStorage } = buildApp({ trust: 'cloudflare-access', teamDomain: 'acme' }, RAW_SOURCE_IP)

    const res = await anonymousSave(app, { 'Cf-Connecting-IP': '6.6.6.6' })
    expect(res.status).toBe(401)

    const denied = storedEvents(sourceStorage).filter(e => e.action === 'save' && e.outcome === 'unauthenticated')
    expect(denied.map(e => e.sourceIp)).toEqual(['203.0.113.7'])
  })

  it('ignores a forged X-Forwarded-For on forwarded-user with allowAnyOrigin', async () => {
    const { app, sourceStorage } = buildApp({ trust: 'forwarded-user', allowAnyOrigin: true }, RAW_SOURCE_IP)

    const res = await anonymousSave(app, { 'X-Forwarded-For': '6.6.6.6' })
    expect(res.status).toBe(401)

    const denied = storedEvents(sourceStorage).filter(e => e.action === 'save' && e.outcome === 'unauthenticated')
    expect(denied.map(e => e.sourceIp)).toEqual(['203.0.113.7'])
  })

  it("still records a verified user's address from the trust mode's header", async () => {
    const { app, sourceStorage } = buildApp(FORWARDED_USER_AUTH, RAW_SOURCE_IP)

    const res = await app.request(
      '/api/v1/pages/home',
      { method: 'DELETE', headers: { ...EDITOR_HEADERS, 'X-Forwarded-For': '198.51.100.4' } },
      FROM_PROXY,
    )
    expect(res.status).toBe(403)

    const denied = storedEvents(sourceStorage).filter(e => e.action === 'delete' && e.outcome === 'forbidden')
    expect(denied.map(e => e.sourceIp)).toEqual(['198.51.100.4'])
  })
})
