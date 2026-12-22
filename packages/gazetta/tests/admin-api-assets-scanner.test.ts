/**
 * Asset routes that change what pages and fragments show tell the background
 * validation scanner, so Site health picks up the change (#1989): uploads
 * (also over an existing name), alt and focal-point edits, replace, rename,
 * language versions added or removed, and delete. A failed change does not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, rm } from 'node:fs/promises'
import { Hono } from 'hono'
import sharp from 'sharp'
import { assetRoutes } from '../src/admin-api/routes/assets.js'
import { staticSourceResolver, createSourceContext } from '../src/admin-api/source-context.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { principalMiddleware } from '../src/admin-api/middleware/principal.js'
import type { RescanCause, ValidationScanner } from '../src/validation/scanner.js'
import { tempDir } from './_helpers/temp.js'

const testDir = tempDir('http-assets-scanner-test-' + Date.now())

beforeEach(async () => {
  await mkdir(testDir, { recursive: true })
})

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true })
})

function buildApp() {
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
  const storage = createFilesystemProvider(testDir)
  const source = createSourceContext({ storage, siteDir: '', manifest: { name: 'test-site' } })
  const app = new Hono()
  app.use('/api/v1/*', principalMiddleware())
  app.route('/api/v1', assetRoutes(staticSourceResolver(source), { scanner }))
  return { app, causes }
}

async function jpegFile(name: string): Promise<File> {
  const bytes = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 128, g: 128, b: 128 } } })
    .jpeg()
    .toBuffer()
  return new File([new Uint8Array(bytes)], name, { type: 'image/jpeg' })
}

async function upload(app: Hono, name: string): Promise<Response> {
  const form = new FormData()
  form.set('file', await jpegFile(`${name}.jpg`))
  form.set('name', name)
  return app.request('/api/v1/assets', { method: 'POST', body: form })
}

async function fileForm(name: string): Promise<FormData> {
  const form = new FormData()
  form.set('file', await jpegFile(name))
  return form
}

describe('asset routes notify the validation scanner', () => {
  it('after an upload, including one over an existing name', async () => {
    const { app, causes } = buildApp()
    expect((await upload(app, 'hero')).status).toBe(201)
    expect((await upload(app, 'hero')).status).toBe(201)
    expect(causes).toEqual([
      { kind: 'asset', name: 'hero' },
      { kind: 'asset', name: 'hero' },
    ])
  })

  it('after an alt or focal-point edit, also for one language', async () => {
    const { app, causes } = buildApp()
    await upload(app, 'hero')
    causes.length = 0
    const patch = (query: string, body: unknown) =>
      app.request(`/api/v1/assets/hero${query}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await patch('', { alt: null })).status).toBe(200)
    expect((await patch('', { focalPoint: { x: 0.2, y: 0.8 } })).status).toBe(200)
    expect((await patch('?locale=fr', { alt: 'Bannière' })).status).toBe(200)
    expect(causes).toEqual([
      { kind: 'asset', name: 'hero' },
      { kind: 'asset', name: 'hero' },
      { kind: 'asset', name: 'hero' },
    ])
  })

  it('after the file is replaced', async () => {
    const { app, causes } = buildApp()
    await upload(app, 'hero')
    causes.length = 0
    const res = await app.request('/api/v1/assets/hero/replace-file', {
      method: 'POST',
      body: await fileForm('new.jpg'),
    })
    expect(res.status).toBe(200)
    expect(causes).toEqual([{ kind: 'asset', name: 'hero' }])
  })

  it('after a language version is added and removed', async () => {
    const { app, causes } = buildApp()
    await upload(app, 'hero')
    causes.length = 0
    const added = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', {
      method: 'POST',
      body: await fileForm('hero.jpg'),
    })
    expect(added.status).toBe(201)
    const removed = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', { method: 'DELETE' })
    expect(removed.status).toBe(204)
    expect(causes).toEqual([
      { kind: 'asset', name: 'hero' },
      { kind: 'asset', name: 'hero' },
    ])
  })

  it('after a rename, a replace and a delete, naming the asset pages now use', async () => {
    const { app, causes } = buildApp()
    await upload(app, 'hero')
    await upload(app, 'banner')
    causes.length = 0
    expect((await app.request('/api/v1/assets/hero/rename-to/cover', { method: 'POST' })).status).toBe(204)
    expect((await app.request('/api/v1/assets/cover/replace-with/banner', { method: 'POST' })).status).toBe(204)
    expect((await app.request('/api/v1/assets/banner', { method: 'DELETE' })).status).toBe(204)
    expect(causes).toEqual([
      { kind: 'asset', name: 'cover' },
      { kind: 'asset', name: 'banner' },
      { kind: 'asset', name: 'banner' },
    ])
  })

  it('not when the change fails', async () => {
    const { app, causes } = buildApp()
    const res = await app.request('/api/v1/assets/missing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: 'x' }),
    })
    expect(res.status).toBe(404)
    expect((await app.request('/api/v1/assets/missing/rename-to/other', { method: 'POST' })).status).toBe(404)
    expect(causes).toEqual([])
  })
})
