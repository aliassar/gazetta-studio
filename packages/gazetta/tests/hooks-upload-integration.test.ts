/**
 * Cut 6 tests: end-to-end upload hook firing.
 *
 * Validates the asset-route wiring: HookRegistry → assetRoutes →
 * POST /api/v1/assets multipart → dispatchBeforeUpload → ingestAsset
 * → dispatchAfterUpload → 201 response.
 *
 * Strategy: mount assetRoutes directly under a Hono app with the
 * principal middleware (none-mode admin), seed a real JPEG via
 * sharp, post the multipart form, assert the hooks fire with the
 * expected shape AND ingestAsset wrote the (potentially mutated)
 * bytes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono } from 'hono'
import sharp from 'sharp'
import { assetRoutes } from '../src/admin-api/routes/assets.js'
import { staticSourceResolver, createSourceContext } from '../src/admin-api/source-context.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { principalMiddleware } from '../src/admin-api/middleware/principal.js'
import { HookRegistry } from '../src/hooks/index.js'
import type {
  AfterUploadHook,
  BeforeUploadHook,
  HookContext,
  UploadHookAsset,
  UploadHookResult,
} from '../src/hooks/index.js'
import type { SiteManifest } from '../src/types.js'
import { tempDir } from './_helpers/temp.js'

const testDir = tempDir('http-hooks-upload-test-' + Date.now())

interface CapturedBefore {
  asset: UploadHookAsset
  byteLength: number
}
interface CapturedAfter {
  asset: UploadHookAsset
  result: UploadHookResult
}

let beforeCalls: CapturedBefore[]
let afterCalls: CapturedAfter[]

beforeEach(async () => {
  await mkdir(testDir, { recursive: true })
  beforeCalls = []
  afterCalls = []
})

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true })
})

async function jpegBuffer(): Promise<Buffer> {
  return sharp({
    create: { width: 64, height: 48, channels: 3, background: { r: 128, g: 128, b: 128 } },
  })
    .jpeg()
    .toBuffer()
}

function multipartForm(fields: Record<string, string | { name: string; bytes: Uint8Array; type: string }>) {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string') {
      form.set(key, value)
    } else {
      form.set(key, new File([value.bytes], value.name, { type: value.type }))
    }
  }
  return form
}

function buildApp(opts: { hooks?: HookRegistry; manifest?: SiteManifest } = {}) {
  const dir = join(testDir, `app-${Math.random().toString(36).slice(2, 8)}`)
  const storage = createFilesystemProvider(dir)
  const source = createSourceContext({ storage, siteDir: '', manifest: opts.manifest })
  const resolve = staticSourceResolver(source)
  const app = new Hono()
  app.use('/api/*', principalMiddleware())
  app.route('/api/v1', assetRoutes(resolve, opts))
  return { app, storage }
}

describe('Cut 6 — beforeUpload + afterUpload firing', () => {
  it('beforeUpload receives the raw asset metadata + bytes', async () => {
    const hooks = new HookRegistry()
    const recordBefore: BeforeUploadHook = async (asset, bytes, _ctx) => {
      beforeCalls.push({ asset, byteLength: bytes.byteLength })
      return { asset, bytes }
    }
    hooks.register('beforeUpload', recordBefore, { name: 'record-before' })
    hooks.seal()

    const { app } = buildApp({ hooks })
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
        alt: 'Hero banner',
      }),
    })
    expect(res.status).toBe(201)
    expect(beforeCalls).toHaveLength(1)
    expect(beforeCalls[0].asset.name).toBe('hero')
    expect(beforeCalls[0].asset.mime).toBe('image/jpeg')
    expect(beforeCalls[0].asset.alt).toBe('Hero banner')
    expect(beforeCalls[0].byteLength).toBe(bytes.byteLength)
  })

  it('beforeUpload context carries the request id and site name', async () => {
    const hooks = new HookRegistry()
    let seen: HookContext | undefined
    const capture: BeforeUploadHook = async (asset, bytes, ctx) => {
      seen = ctx
      return { asset, bytes }
    }
    hooks.register('beforeUpload', capture, { name: 'capture' })
    hooks.seal()

    const { app } = buildApp({ hooks, manifest: { name: 'Test Site' } as SiteManifest })
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      headers: { 'x-request-id': 'req-998' },
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(res.status).toBe(201)
    expect(seen?.requestId).toBe('req-998')
    expect(seen?.site.name).toBe('Test Site')
  })

  it('afterUpload fires with the persisted asset hash', async () => {
    const hooks = new HookRegistry()
    const recordAfter: AfterUploadHook = async (asset, result, _ctx) => {
      afterCalls.push({ asset, result })
    }
    hooks.register('afterUpload', recordAfter, { name: 'record-after' })
    hooks.seal()

    const { app } = buildApp({ hooks })
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(res.status).toBe(201)
    expect(afterCalls).toHaveLength(1)
    expect(afterCalls[0].asset.name).toBe('hero')
    expect(afterCalls[0].result.hash).toMatch(/^[a-f0-9]+$/)
  })

  it('beforeUpload mutates the asset name → ingestAsset persists under the new name', async () => {
    const hooks = new HookRegistry()
    const renameHook: BeforeUploadHook = async (asset, bytes, _ctx) => ({
      asset: { ...asset, name: `${asset.name}-renamed` },
      bytes,
    })
    hooks.register('beforeUpload', renameHook, { name: 'rename' })
    hooks.seal()

    const { app, storage } = buildApp({ hooks })
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { manifest: { name: string } }
    expect(body.manifest.name).toBe('hero-renamed')
    // Storage actually has the renamed manifest.
    expect(await storage.exists('assets/hero-renamed.asset.json')).toBe(true)
    expect(await storage.exists('assets/hero.asset.json')).toBe(false)
  })

  it('beforeUpload alt mutation flows through to the persisted manifest', async () => {
    const hooks = new HookRegistry()
    const autoAlt: BeforeUploadHook = async (asset, bytes, _ctx) => ({
      asset: { ...asset, alt: 'auto-generated alt text' },
      bytes,
    })
    hooks.register('beforeUpload', autoAlt, { name: 'auto-alt' })
    hooks.seal()

    const { app, storage } = buildApp({ hooks })
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
        // No alt in the upload form — beforeUpload supplies it.
      }),
    })
    expect(res.status).toBe(201)
    const persisted = await storage.readFile('assets/hero.asset.json')
    const manifest = JSON.parse(persisted)
    expect(manifest.alt).toBe('auto-generated alt text')
  })

  it('beforeUpload throw returns 409 HOOK_CANCELLED with no storage write', async () => {
    const hooks = new HookRegistry()
    const reject: BeforeUploadHook = async () => {
      throw new Error('upload blocked')
    }
    hooks.register('beforeUpload', reject, { name: 'reject-uploads' })
    hooks.seal()

    const { app, storage } = buildApp({ hooks })
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(res.status).toBe(409)
    const body = (await res.json()) as { code: string; hook: string; reason: string }
    expect(body.code).toBe('HOOK_CANCELLED')
    expect(body.hook).toBe('reject-uploads')
    expect(body.reason).toContain('upload blocked')
    // Storage didn't get the manifest
    expect(await storage.exists('assets/hero.asset.json')).toBe(false)
  })

  it('upload works without hooks (opts.hooks undefined)', async () => {
    const { app, storage } = buildApp({})
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(res.status).toBe(201)
    expect(await storage.exists('assets/hero.asset.json')).toBe(true)
    // No hooks fired
    expect(beforeCalls).toHaveLength(0)
    expect(afterCalls).toHaveLength(0)
  })

  it('beforeUpload runs in priority order; mutations chain', async () => {
    const hooks = new HookRegistry()
    const trim: BeforeUploadHook = async (asset, bytes, _ctx) => ({
      asset: { ...asset, name: asset.name.trim() },
      bytes,
    })
    const lower: BeforeUploadHook = async (asset, bytes, _ctx) => ({
      asset: { ...asset, name: asset.name.toLowerCase() },
      bytes,
    })
    hooks.register('beforeUpload', trim, { name: 'trim', priority: 50 })
    hooks.register('beforeUpload', lower, { name: 'lower', priority: 100 })
    hooks.seal()

    const { app, storage } = buildApp({ hooks })
    const bytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: '  HERO  ',
      }),
    })
    expect(res.status).toBe(201)
    // The persisted manifest's `name` is the post-hook value
    // (trim → lower-case). Filesystem is case-insensitive on
    // macOS APFS, so we assert via the manifest body, not via
    // case-sensitive storage.exists() probes.
    const body = (await res.json()) as { manifest: { name: string } }
    expect(body.manifest.name).toBe('hero')
    const persisted = await storage.readFile('assets/hero.asset.json')
    expect(JSON.parse(persisted).name).toBe('hero')
  })
})

describe('upload hooks on replace-file', () => {
  async function seedHero(app: Hono) {
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { manifest: { hash: string } }).manifest.hash
  }

  async function pngBytes(): Promise<Uint8Array> {
    const buf = await sharp({ create: { width: 90, height: 30, channels: 3, background: { r: 9, g: 9, b: 9 } } })
      .png()
      .toBuffer()
    return new Uint8Array(buf)
  }

  function replaceFile(app: Hono, bytes: Uint8Array) {
    return app.request('/api/v1/assets/hero/replace-file', {
      method: 'POST',
      body: multipartForm({ file: { name: 'new.png', bytes, type: 'image/png' } }),
    })
  }

  it('a cancelling beforeUpload hook stops the replace and writes nothing', async () => {
    const hooks = new HookRegistry()
    let armed = false
    const reject: BeforeUploadHook = async (asset, bytes) => {
      if (armed) throw new Error('replace blocked')
      return { asset, bytes }
    }
    hooks.register('beforeUpload', reject, { name: 'reject-replace' })
    hooks.seal()
    const { app, storage } = buildApp({ hooks })
    const hash = await seedHero(app)
    const filesBefore = (await storage.readDir('assets')).map(e => e.name).sort()
    const manifestBefore = await storage.readFile('assets/hero.asset.json')
    armed = true

    const res = await replaceFile(app, await pngBytes())

    expect(res.status).toBe(409)
    const body = (await res.json()) as { code: string; hook: string; reason: string }
    expect(body).toMatchObject({ code: 'HOOK_CANCELLED', hook: 'reject-replace' })
    expect(body.reason).toContain('replace blocked')
    expect(await storage.readFile('assets/hero.asset.json')).toBe(manifestBefore)
    expect(JSON.parse(manifestBefore).hash).toBe(hash)
    expect((await storage.readDir('assets')).map(e => e.name).sort()).toEqual(filesBefore)
  })

  it('beforeUpload sees the new bytes and its byte changes are what gets stored; afterUpload sees the new hash', async () => {
    const hooks = new HookRegistry()
    const replacement = await pngBytes()
    const seen: { name: string; mime: string; size: number }[] = []
    const after: CapturedAfter[] = []
    let armed = false
    const swap: BeforeUploadHook = async (asset, bytes) => {
      if (!armed) return { asset, bytes }
      seen.push({ name: asset.name, mime: asset.mime, size: bytes.byteLength })
      // Rename attempts are ignored on replace: the asset keeps its name.
      return { asset: { ...asset, name: 'renamed' }, bytes: replacement }
    }
    const record: AfterUploadHook = async (asset, result) => {
      after.push({ asset, result })
    }
    hooks.register('beforeUpload', swap, { name: 'swap' })
    hooks.register('afterUpload', record, { name: 'record' })
    hooks.seal()
    const { app, storage } = buildApp({ hooks })
    await seedHero(app)
    after.length = 0
    armed = true

    const sent = new Uint8Array(await jpegBuffer())
    const res = await replaceFile(app, sent)

    expect(res.status).toBe(200)
    expect(seen).toEqual([{ name: 'hero', mime: 'image/png', size: sent.byteLength }])
    const manifest = JSON.parse(await storage.readFile('assets/hero.asset.json'))
    // The hook's PNG, not the JPEG that was sent, was stored.
    expect(manifest).toMatchObject({ name: 'hero', mime: 'image/png', width: 90, height: 30 })
    expect(await storage.exists('assets/renamed.asset.json')).toBe(false)
    expect(after).toHaveLength(1)
    expect(after[0].asset.name).toBe('hero')
    expect(after[0].result.hash).toBe(manifest.hash)
  })
})

describe('afterUpload receives the stored asset', () => {
  async function png(width: number, height: number): Promise<Uint8Array> {
    const buf = await sharp({ create: { width, height, channels: 3, background: { r: 200, g: 10, b: 10 } } })
      .png()
      .toBuffer()
    return new Uint8Array(buf)
  }

  function recordingHooks(after: CapturedAfter[]) {
    const hooks = new HookRegistry()
    const record: AfterUploadHook = async (asset, result) => {
      after.push({ asset, result })
    }
    hooks.register('afterUpload', record, { name: 'record' })
    hooks.seal()
    return hooks
  }

  it('upload: mime, size, dimensions and path come from the stored manifest, not the browser', async () => {
    const after: CapturedAfter[] = []
    const { app, storage } = buildApp({ hooks: recordingHooks(after) })
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.png', bytes: await png(40, 20), type: 'application/octet-stream' },
        name: 'hero',
        alt: 'A red block',
      }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { bytesPath: string }
    const manifest = JSON.parse(await storage.readFile('assets/hero.asset.json'))

    expect(after).toHaveLength(1)
    const [{ asset, result }] = after
    expect(asset).toEqual({
      name: 'hero',
      mime: manifest.mime,
      size: manifest.size,
      width: 40,
      height: 20,
      alt: 'A red block',
    })
    expect(asset.mime).toBe('image/png')
    expect(result.asset).toEqual(asset)
    expect(result.hash).toBe(manifest.hash)
    expect(result.path).toBe(body.bytesPath)
    expect(await storage.exists(result.path)).toBe(true)
  })

  it('replace file: the asset and path describe the new stored bytes', async () => {
    const after: CapturedAfter[] = []
    const { app, storage } = buildApp({ hooks: recordingHooks(after) })
    const seeded = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(seeded.status).toBe(201)
    after.length = 0

    const res = await app.request('/api/v1/assets/hero/replace-file', {
      method: 'POST',
      body: multipartForm({ file: { name: 'new.png', bytes: await png(90, 30), type: 'application/octet-stream' } }),
    })
    expect(res.status).toBe(200)
    const manifest = JSON.parse(await storage.readFile('assets/hero.asset.json'))

    expect(after).toHaveLength(1)
    const [{ asset, result }] = after
    expect(asset).toMatchObject({ name: 'hero', mime: 'image/png', size: manifest.size, width: 90, height: 30 })
    expect(result.hash).toBe(manifest.hash)
    expect(result.path).toBe(`assets/hero-${manifest.hash}.png`)
    expect(await storage.exists(result.path)).toBe(true)
  })
})
