/**
 * Admin writes that change content without a page or fragment save each
 * record exactly one audit event (#1392): creating a page or fragment
 * (`save`), uploading, replacing, editing the alt text or language bytes
 * of an asset (`save`), renaming an asset (`rename`), deleting one
 * (`delete`), and fetching into the editing target (`publish`).
 *
 * Per rule 26: every test builds its own memory storages and app.
 */
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import type { Hono } from 'hono'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { createHistoryAuditProvider, type AuditEvent } from '../src/audit/index.js'
import { memoryStorage, type MemoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'

interface Built {
  app: Hono
  storage: MemoryStorage
  remote: MemoryStorage
}

function build(): Built {
  const storage = memoryStorage()
  const remote = memoryStorage()
  const targetConfigs = {
    local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true },
    remote: { storage: remote, type: 'esi' as const, environment: 'staging' as const, publicStorage: false },
  }
  const source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: { name: 'test-site', targets: targetConfigs, locales: { default: 'en', supported: ['en', 'fr'] } },
  })
  const app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: starterTemplatesDir,
    targets: new Map([
      ['local', storage],
      ['remote', remote],
    ]),
    targetConfigs,
    disableCacheStatsLogger: true,
  })
  return { app, storage, remote }
}

async function events(storage: MemoryStorage): Promise<AuditEvent[]> {
  return createHistoryAuditProvider({ storage, instance: 'reader-only' }).query!({})
}

/** Events recorded for one scope (the query returns them newest first). */
async function eventsFor(storage: MemoryStorage, kind: string, name: string): Promise<AuditEvent[]> {
  return (await events(storage)).filter(e => e.scope.kind === kind && e.scope.name === name)
}

/** The events in `after` that weren't in `before`. */
function added(before: AuditEvent[], after: AuditEvent[]): AuditEvent[] {
  const seen = before.map(e => JSON.stringify(e))
  return after.filter(e => {
    const i = seen.indexOf(JSON.stringify(e))
    if (i === -1) return true
    seen.splice(i, 1)
    return false
  })
}

async function jpeg(color: number): Promise<Uint8Array> {
  const buf = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: color, g: 0, b: 0 } } })
    .jpeg()
    .toBuffer()
  return new Uint8Array(buf)
}

function fileForm(bytes: Uint8Array, extra: Record<string, string> = {}): FormData {
  const form = new FormData()
  form.set('file', new File([bytes], 'hero.jpg', { type: 'image/jpeg' }))
  for (const [k, v] of Object.entries(extra)) form.set(k, v)
  return form
}

async function upload(app: Hono, name: string, color = 10): Promise<Response> {
  return app.request('/api/v1/assets', { method: 'POST', body: fileForm(await jpeg(color), { name }) })
}

describe('admin writes record one audit event (#1392)', () => {
  it('creating a page records one save', async () => {
    const { app, storage } = build()
    const res = await app.request('/api/v1/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'about', template: 'page-default' }),
    })
    expect(res.status).toBe(200)
    const recorded = await eventsFor(storage, 'page', 'about')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'save', outcome: 'success' })
    expect(recorded[0].actor.id).toBeTruthy()
  })

  it('creating a fragment records one save', async () => {
    const { app, storage } = build()
    const res = await app.request('/api/v1/fragments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'promo', template: 'page-default' }),
    })
    expect(res.status).toBe(200)
    const recorded = await eventsFor(storage, 'fragment', 'promo')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'save', outcome: 'success' })
  })

  it('uploading an asset records one save', async () => {
    const { app, storage } = build()
    expect((await upload(app, 'hero')).status).toBe(201)
    const recorded = await eventsFor(storage, 'asset', 'hero')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'save', outcome: 'success' })
  })

  it("editing an asset's alt text records one save", async () => {
    const { app, storage } = build()
    await upload(app, 'hero')
    const before = await eventsFor(storage, 'asset', 'hero')
    const res = await app.request('/api/v1/assets/hero?locale=fr', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alt: 'Coucher de soleil' }),
    })
    expect(res.status).toBe(200)
    const recorded = added(before, await eventsFor(storage, 'asset', 'hero'))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'save', outcome: 'success', metadata: { locale: 'fr' } })
  })

  it("adding and removing an asset's language bytes each record one save", async () => {
    const { app, storage } = build()
    await upload(app, 'hero')
    const before = await eventsFor(storage, 'asset', 'hero')
    const add = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', {
      method: 'POST',
      body: fileForm(await jpeg(200)),
    })
    expect(add.status).toBe(201)
    const afterAdd = added(before, await eventsFor(storage, 'asset', 'hero'))
    expect(afterAdd).toHaveLength(1)
    expect(afterAdd[0]).toMatchObject({ action: 'save', outcome: 'success', metadata: { locale: 'fr' } })

    const remove = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', { method: 'DELETE' })
    expect(remove.status).toBe(204)
    const afterRemove = added([...before, ...afterAdd], await eventsFor(storage, 'asset', 'hero'))
    expect(afterRemove).toHaveLength(1)
    expect(afterRemove[0]).toMatchObject({ action: 'save', outcome: 'success', metadata: { locale: 'fr' } })
  })

  it('removing a language version stored with a capital code records that code', async () => {
    const { app, storage } = build()
    await upload(app, 'hero')
    await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', { method: 'POST', body: fileForm(await jpeg(200)) })
    // What the route wrote before it lowercased the code.
    for (const [path, bytes] of storage.dump()) {
      if (path.startsWith('assets/') && /\.fr\./.test(path)) {
        storage.seedBytes({ [path.replace(/\.fr\./, '.FR.')]: bytes })
        await storage.rm(path)
      }
    }
    const before = await eventsFor(storage, 'asset', 'hero')
    const res = await app.request('/api/v1/assets/hero/locale-bytes?locale=FR', { method: 'DELETE' })
    expect(res.status).toBe(204)
    const recorded = added(before, await eventsFor(storage, 'asset', 'hero'))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'save', outcome: 'success', metadata: { locale: 'FR' } })
  })

  it("replacing an asset's file records one save", async () => {
    const { app, storage } = build()
    await upload(app, 'hero')
    const before = await eventsFor(storage, 'asset', 'hero')
    const res = await app.request('/api/v1/assets/hero/replace-file', {
      method: 'POST',
      body: fileForm(await jpeg(150)),
    })
    expect(res.status).toBe(200)
    const recorded = added(before, await eventsFor(storage, 'asset', 'hero'))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'save', outcome: 'success' })
  })

  it('replacing an asset with another records one delete of the original', async () => {
    const { app, storage } = build()
    await upload(app, 'hero')
    await upload(app, 'banner', 90)
    const before = await eventsFor(storage, 'asset', 'hero')
    const res = await app.request('/api/v1/assets/hero/replace-with/banner', { method: 'POST' })
    expect(res.status).toBe(204)
    const recorded = added(before, await eventsFor(storage, 'asset', 'hero'))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'delete', outcome: 'success', metadata: { replacedWith: 'banner' } })
  })

  it('renaming an asset records one rename', async () => {
    const { app, storage } = build()
    await upload(app, 'hero')
    const before = await eventsFor(storage, 'asset', 'hero')
    const res = await app.request('/api/v1/assets/hero/rename-to/banner', { method: 'POST' })
    expect(res.status).toBe(204)
    const recorded = added(before, await eventsFor(storage, 'asset', 'hero'))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'rename', outcome: 'success', metadata: { newName: 'banner' } })
  })

  it('deleting an asset records one delete', async () => {
    const { app, storage } = build()
    await upload(app, 'hero')
    const before = await eventsFor(storage, 'asset', 'hero')
    const res = await app.request('/api/v1/assets/hero', { method: 'DELETE' })
    expect(res.status).toBe(204)
    const recorded = added(before, await eventsFor(storage, 'asset', 'hero'))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'delete', outcome: 'success' })
  })

  it('a refused asset write records no success event', async () => {
    const { app, storage } = build()
    const res = await app.request('/api/v1/assets/missing', { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(await eventsFor(storage, 'asset', 'missing')).toHaveLength(0)
  })

  it('fetching into the editing target records one publish', async () => {
    const { app, storage, remote } = build()
    remote.seed({ 'pages/home/page.json': JSON.stringify({ template: 'page-default', components: [] }) })
    const res = await app.request('/api/v1/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'remote' }),
    })
    expect(res.status).toBe(200)
    const recorded = (await events(storage)).filter(e => e.action === 'publish')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      outcome: 'success',
      scope: { kind: 'site', name: 'local' },
      metadata: { source: 'remote', target: 'local', items: ['pages/home'] },
    })
  })

  it('a fetch whose copy fails records a write-failed publish', async () => {
    const { app, storage, remote } = build()
    remote.seed({ 'pages/home/page.json': JSON.stringify({ template: 'page-default', components: [] }) })
    const read = remote.readFile.bind(remote)
    remote.readFile = async (path: string) => {
      if (path.startsWith('pages/')) throw new Error('read failed')
      return read(path)
    }
    const res = await app.request('/api/v1/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'remote' }),
    })
    expect(res.status).toBe(500)
    const recorded = (await events(storage)).filter(e => e.action === 'publish')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      outcome: 'write-failed',
      scope: { kind: 'site', name: 'local' },
      metadata: { source: 'remote', failedItems: [{ item: 'pages/home' }] },
    })
  })
})
