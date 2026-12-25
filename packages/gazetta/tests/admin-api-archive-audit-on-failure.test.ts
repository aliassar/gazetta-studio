/**
 * Once an archive, restore, alias edit or purge is on disk, it is in the
 * audit log, even when a later step of the same request fails (#2018).
 *
 * The later steps are the alias-sidecar rebuild (fails here through the
 * storage) and the cache invalidation (fails here through the cache).
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { Hono } from 'hono'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext, type SourceContext } from '../src/admin-api/source-context.js'
import { createHistoryAuditProvider, type AuditEvent } from '../src/audit/index.js'
import { createContentRoot } from '../src/content-root.js'
import { readReviewSidecar } from '../src/review/index.js'
import type { WriteFileOptions } from '../src/types.js'
import { memoryStorage, type MemoryStorage } from './_helpers/memory-storage.js'

let app: Hono
let storage: MemoryStorage
let source: SourceContext
/** Writes to a path containing this text fail. */
let failWritesTo: string | null

const live = JSON.stringify({ template: 'page-default', content: {} })
const archived = JSON.stringify({
  template: 'page-default',
  content: {},
  archived: true,
  archivedAt: '2026-01-01T00:00:00.000Z',
  archivedBy: 'alice@example.com',
  aliasOf: 'home',
})

function setup(seed: Record<string, string> = {}) {
  const memory = memoryStorage()
  failWritesTo = null
  storage = {
    ...memory,
    async writeFile(path: string, content: string, opts?: WriteFileOptions) {
      if (failWritesTo && path.includes(failWritesTo)) throw new Error('storage unavailable')
      return memory.writeFile(path, content, opts)
    },
  }
  storage.seed({
    'pages/home/page.json': live,
    'pages/about/page.json': live,
    'pages/landing/page.json': live,
    'pages/old/page.json': archived,
    'fragments/header/fragment.json': JSON.stringify({ template: 'header-layout', content: {} }),
    ...seed,
  })
  const targetConfigs = {
    // A public target keeps no audit log.
    local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true, publicStorage: false },
  }
  source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: { name: 'test-site', targets: targetConfigs },
    targetName: 'local',
  })
  app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: '/test-project/templates',
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
  })
}

/** The item's audit events, oldest first. */
async function eventsFor(name: string): Promise<AuditEvent[]> {
  const reader = createHistoryAuditProvider({ storage, instance: 'reader-only' })
  return (await reader.query!({})).filter(e => e.scope.name === name).reverse()
}

async function readManifest(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await storage.readFile(path)) as Record<string, unknown>
}

const send = (method: string, path: string, body?: unknown) =>
  app.request(`/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })

describe('audit events when the alias-sidecar rebuild fails', () => {
  beforeEach(() => {
    setup()
    failWritesTo = 'alias-targets'
  })

  it.each([
    ['a page with an alias', 'pages', 'landing', 'page.json', { aliasOf: 'home' }],
    ['a page without an alias', 'pages', 'landing', 'page.json', undefined],
    ['a fragment', 'fragments', 'header', 'fragment.json', undefined],
  ])('archiving %s records the archive', async (_case, kind, name, file, body) => {
    const res = await send('POST', `/${kind}/${name}/archive`, body)
    expect(res.status).toBe(500)
    expect((await readManifest(`${kind}/${name}/${file}`)).archived).toBe(true)

    const events = await eventsFor(name)
    expect(events.map(e => [e.action, e.outcome])).toEqual([['archive', 'success']])
    if (body) expect(events[0].metadata).toMatchObject(body)
  })

  it('archiving again after the failure answers 200 and records nothing more', async () => {
    await send('POST', '/pages/landing/archive', { aliasOf: 'home' })
    failWritesTo = null
    const res = await send('POST', '/pages/landing/archive', { aliasOf: 'home' })
    expect(res.status).toBe(200)
    expect((await eventsFor('landing')).map(e => e.action)).toEqual(['archive'])
  })

  it('restoring records the unarchive', async () => {
    const res = await send('POST', '/pages/old/unarchive')
    expect(res.status).toBe(500)
    expect(await readManifest('pages/old/page.json')).not.toHaveProperty('archived')
    expect((await eventsFor('old')).map(e => [e.action, e.outcome])).toEqual([['unarchive', 'success']])
  })

  it('changing the alias records the edit', async () => {
    const res = await send('PATCH', '/pages/old/alias', { aliasOf: 'about' })
    expect(res.status).toBe(500)
    expect((await readManifest('pages/old/page.json')).aliasOf).toBe('about')
    const events = await eventsFor('old')
    expect(events.map(e => [e.action, e.outcome])).toEqual([['archive', 'success']])
    expect(events[0].metadata).toMatchObject({ aliasEdited: true, aliasOf: 'about' })
  })
})

describe('archiving an item waiting for review when the alias-sidecar rebuild fails', () => {
  const statePath = '.gazetta/review/page/landing/state.json'

  it('records the withdrawal and the archive, and resets the review', async () => {
    setup({
      [statePath]: JSON.stringify({
        state: 'pending-review',
        submitter: 'alice@example.com',
        requiredApprovers: 1,
        submittedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    })
    failWritesTo = 'alias-targets'
    const res = await send('POST', '/pages/landing/archive')
    expect(res.status).toBe(500)

    const events = await eventsFor('landing')
    expect(events.map(e => e.action)).toEqual(['review-withdraw', 'archive'])
    expect(events[1].metadata).toMatchObject({ priorReviewState: 'pending-review' })
    expect(await readReviewSidecar(createContentRoot(storage, ''), 'page', 'landing')).toBeNull()
  })

  it('an unreadable review state leaves the page live, with nothing recorded', async () => {
    setup({ [statePath]: '{ not json' })
    const res = await send('POST', '/pages/landing/archive')
    expect(res.status).toBe(500)
    expect(await readManifest('pages/landing/page.json')).not.toHaveProperty('archived')
    expect(await eventsFor('landing')).toEqual([])
  })
})

it('a failed manifest write records no archive', async () => {
  setup()
  failWritesTo = 'pages/landing/page.json'
  const res = await send('POST', '/pages/landing/archive')
  expect(res.status).toBe(500)
  expect(await eventsFor('landing')).toEqual([])
})

it('a purge is recorded when the cache invalidation after it fails', async () => {
  setup()
  source.cache.invalidatePrefix = async () => {
    throw new Error('cache unavailable')
  }
  const res = await send('DELETE', '/pages/old/purge')
  expect(res.status).toBe(500)
  expect(await storage.exists('pages/old/page.json')).toBe(false)
  const events = await eventsFor('old')
  expect(events.map(e => [e.action, e.outcome])).toEqual([['purge', 'success']])
  expect(events[0].metadata).toMatchObject({ archivedBy: 'alice@example.com' })
})
