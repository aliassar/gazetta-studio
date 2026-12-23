/**
 * HTTP-level tests for the `/api/v1/assets` route. POST verifies the route
 * adapter correctly wires multipart → ingest → HTTP response; GET verifies
 * list → response. Ingest and list correctness themselves are covered by
 * assets-ingest.test.ts and assets-list.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono } from 'hono'
import sharp from 'sharp'
import { assetRoutes } from '../src/admin-api/routes/assets.js'
import { staticSourceResolver, createSourceContext } from '../src/admin-api/source-context.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { principalMiddleware } from '../src/admin-api/middleware/principal.js'
import { tempDir } from './_helpers/temp.js'
import { ErrorResponseSchema } from '../src/admin-api/schemas/error.js'
import { AssetReplaceFileResponseSchema, LocaleBytesUploadResponseSchema } from '../src/admin-api/schemas/assets.js'

/** A 400 answered as a problem body with exactly this `detail`. */
async function expectBadRequest(res: Response, detail: string): Promise<void> {
  expect(res.headers.get('content-type')).toBe('application/problem+json')
  // Schema failures also list their `issues`.
  expect(ErrorResponseSchema.parse(await res.json())).toMatchObject({
    type: 'about:blank',
    title: 'Bad Request',
    status: 400,
    detail,
    code: 'BAD_REQUEST',
  })
}

const testDir = tempDir('http-assets-test-' + Date.now())

beforeEach(async () => {
  await mkdir(testDir, { recursive: true })
})

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true })
})

function buildApp() {
  const storage = createFilesystemProvider(testDir)
  // Storage is already rooted at `testDir`, so siteDir within that root
  // is the empty string — otherwise content paths double the prefix.
  const source = createSourceContext({ storage, siteDir: '', manifest: { name: 'test-site' } })
  const resolve = staticSourceResolver(source)
  const app = new Hono()
  // Wire the principal middleware (none-mode by default → admin role)
  // so the capability gates on the routes are populated. Tests bypass
  // createAdminApp; they need to wire what createAdminApp wires.
  app.use('/api/v1/*', principalMiddleware())
  app.route('/api/v1', assetRoutes(resolve))
  return { app, storage }
}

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

describe('POST /api/assets', () => {
  it('201s a valid JPEG upload with alt', async () => {
    const { app } = buildApp()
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
    const body = await res.json()
    expect(body.manifest.name).toBe('hero')
    expect(body.manifest.mime).toBe('image/jpeg')
    expect(body.manifest.alt).toBe('Hero banner')
    expect(body.bytesPath).toMatch(/^assets\/hero-[0-9a-f]{8}\.jpg$/)

    // Bytes landed on disk
    const onDisk = await readFile(join(testDir, body.bytesPath))
    expect(Buffer.compare(onDisk, bytes)).toBe(0)
  })

  it('treats empty alt string as "decorative"', async () => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()

    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'decorative-hero',
        alt: '',
      }),
    })

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.manifest.alt).toBe('')
  })

  it('treats missing alt field as "not set" (null)', async () => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()

    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'no-alt',
      }),
    })

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.manifest.alt).toBeNull()
  })

  it('keeps alt and focal point when a file is re-uploaded under the same name (#1349)', async () => {
    const { app } = buildApp()
    const first = await jpegBuffer()
    const up1 = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(first), type: 'image/jpeg' },
        name: 'hero',
        alt: 'Red banner',
      }),
    })
    expect(up1.status).toBe(201)
    const patch = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ focalPoint: { x: 0.25, y: 0.75 } }),
    })
    expect(patch.status).toBe(200)

    const second = await sharp({
      create: { width: 80, height: 60, channels: 3, background: { r: 200, g: 10, b: 10 } },
    })
      .jpeg()
      .toBuffer()
    const up2 = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(second), type: 'image/jpeg' },
        name: 'hero',
      }),
    })
    expect(up2.status).toBe(201)
    const body = await up2.json()
    expect(body.manifest.width).toBe(80)
    expect(body.manifest.alt).toBe('Red banner')
    expect(body.manifest.focalPoint).toEqual({ x: 0.25, y: 0.75 })

    const onDisk = JSON.parse(await readFile(join(testDir, 'assets/hero.asset.json'), 'utf-8'))
    expect(onDisk.alt).toBe('Red banner')
    expect(onDisk.focalPoint).toEqual({ x: 0.25, y: 0.75 })
  })

  it('a re-upload of another kind keeps neither alt nor focal point', async () => {
    const { app } = buildApp()
    const up1 = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
        name: 'hero',
        alt: 'Red banner',
      }),
    })
    expect(up1.status).toBe(201)
    await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ focalPoint: { x: 0.25, y: 0.75 } }),
    })
    const wav = Buffer.alloc(108)
    wav.write('RIFF', 0)
    wav.writeUInt32LE(100, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(8000, 24)
    wav.writeUInt32LE(8000, 28)
    wav.writeUInt16LE(1, 32)
    wav.writeUInt16LE(8, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(64, 40)
    const up2 = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({ file: { name: 'hero.wav', bytes: new Uint8Array(wav), type: 'audio/wav' }, name: 'hero' }),
    })
    expect(up2.status).toBe(201)
    const onDisk = JSON.parse(await readFile(join(testDir, 'assets/hero.asset.json'), 'utf-8'))
    expect(onDisk.mime).toBe('audio/wav')
    expect(onDisk.alt).toBeNull()
    expect(onDisk.focalPoint).toBeUndefined()
  })

  it('a re-upload that sets alt replaces the old alt', async () => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()
    for (const alt of ['Old alt', 'New alt']) {
      const res = await app.request('/api/v1/assets', {
        method: 'POST',
        body: multipartForm({
          file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
          name: 'hero',
          alt,
        }),
      })
      expect(res.status).toBe(201)
    }
    const onDisk = JSON.parse(await readFile(join(testDir, 'assets/hero.asset.json'), 'utf-8'))
    expect(onDisk.alt).toBe('New alt')
  })

  it('400s when file field is missing', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({ name: 'hero' }),
    })
    expect(res.status).toBe(400)
    await expectBadRequest(res, 'Missing or invalid "file" field')
  })

  it.each([
    ['missing', undefined],
    ['empty', ''],
  ])('400s when name field is %s', async (_label, name) => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()
    const fields: Parameters<typeof multipartForm>[0] = {
      file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
    }
    if (name !== undefined) fields.name = name
    const res = await app.request('/api/v1/assets', { method: 'POST', body: multipartForm(fields) })
    expect(res.status).toBe(400)
    await expectBadRequest(res, 'Missing or invalid "name" field')
  })

  it('400s with ASSET_MIME_MISMATCH for an unsupported format', async () => {
    const { app } = buildApp()
    const webp = await sharp({
      create: { width: 10, height: 10, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .webp()
      .toBuffer()

    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'x.webp', bytes: new Uint8Array(webp), type: 'image/webp' },
        name: 'rejected',
      }),
    })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.code).toBe('ASSET_MIME_MISMATCH')
  })

  it('400s with ASSET_PATH_TRAVERSAL for a path-traversing name', async () => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()

    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: '../etc/passwd',
      }),
    })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.code).toBe('ASSET_PATH_TRAVERSAL')
  })

  it('201s a 600 px static GIF and writes its 400w GIF variant', async () => {
    const { app } = buildApp()
    const bytes = await gifFrame(255)

    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'banner.gif', bytes: new Uint8Array(bytes), type: 'image/gif' },
        name: 'banner',
      }),
    })

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.manifest.variants.map((v: { width: number }) => v.width)).toEqual([400])
    const variant = await readFile(join(testDir, 'assets', body.manifest.variants[0].path))
    const meta = await sharp(variant).metadata()
    expect(meta.format).toBe('gif')
    expect(meta.width).toBe(400)
  })

  it('writes no variants for a 600 px animated GIF', async () => {
    const { app } = buildApp()
    const bytes = await sharp([await gifFrame(255), await gifFrame(0)], { join: { animated: true } })
      .gif()
      .toBuffer()

    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'spinner.gif', bytes: new Uint8Array(bytes), type: 'image/gif' },
        name: 'spinner',
      }),
    })

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.manifest.animated).toBe(true)
    expect(body.manifest.variants ?? []).toEqual([])
  })
})

async function gifFrame(red: number): Promise<Buffer> {
  return sharp({ create: { width: 600, height: 20, channels: 3, background: { r: red, g: 0, b: 0 } } })
    .gif()
    .toBuffer()
}

describe('GET /api/assets', () => {
  it('returns an empty array when the target has no assets', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  it('lists uploaded assets', async () => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()

    // Upload two assets
    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'a.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'asset-one',
        alt: 'First asset',
      }),
    })
    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'b.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'asset-two',
      }),
    })

    const res = await app.request('/api/v1/assets')
    expect(res.status).toBe(200)
    const summaries = (await res.json()) as Array<{ name: string; alt: string | null }>
    expect(summaries).toHaveLength(2)
    expect(summaries.map(s => s.name).sort()).toEqual(['asset-one', 'asset-two'])
    const assetOne = summaries.find(s => s.name === 'asset-one')
    expect(assetOne?.alt).toBe('First asset')
  })

  it('returns summaries with expected shape', async () => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()

    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'a.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'shape-test',
        alt: 'Shape',
      }),
    })

    const res = await app.request('/api/v1/assets')
    const [summary] = (await res.json()) as Array<Record<string, unknown>>
    // Summary fields present
    expect(summary.name).toBe('shape-test')
    expect(summary.kind).toBe('embedded')
    expect(summary.mime).toBe('image/jpeg')
    expect(typeof summary.size).toBe('number')
    expect(typeof summary.hash).toBe('string')
    expect(summary.alt).toBe('Shape')
    // Private fields NOT in summary
    expect('uploadedBy' in summary).toBe(false)
  })
})

describe('GET /api/assets/:name', () => {
  it('returns a single-asset summary by name', async () => {
    const { app } = buildApp()
    const bytes = await jpegBuffer()

    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'a.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'single',
        alt: 'Single asset',
      }),
    })

    const res = await app.request('/api/v1/assets/single')
    expect(res.status).toBe(200)
    const summary = (await res.json()) as Record<string, unknown>
    expect(summary.name).toBe('single')
    expect(summary.mime).toBe('image/jpeg')
    expect(summary.alt).toBe('Single asset')
    // Same summary shape as the list endpoint — no private fields.
    expect('uploadedBy' in summary).toBe(false)
  })

  it('404s when the asset does not exist', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets/nope')
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.code).toBe('ASSET_MANIFEST_NOT_FOUND')
  })
})

describe('DELETE /api/assets/:name', () => {
  async function uploadHero(app: Hono) {
    const bytes = await jpegBuffer()
    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name: 'hero',
        alt: 'Hero',
      }),
    })
  }

  it('204s when the asset has no refs', async () => {
    const { app } = buildApp()
    await uploadHero(app)

    const res = await app.request('/api/v1/assets/hero', { method: 'DELETE' })
    expect(res.status).toBe(204)

    // Asset is gone from the list.
    const listRes = await app.request('/api/v1/assets')
    expect(await listRes.json()).toEqual([])
  })

  it('204s for a source without a manifest — the route falls back to an internal load', async () => {
    // Regression: the route loads the site through the source's cache,
    // which needs a manifest; manifest-less sources (legal per
    // SourceContext) must fall through to deleteAsset's own load.
    const storage = createFilesystemProvider(testDir)
    const source = createSourceContext({ storage, siteDir: '' })
    const app = new Hono()
    app.use('/api/v1/*', principalMiddleware())
    app.route('/api/v1', assetRoutes(staticSourceResolver(source)))
    await uploadHero(app)

    const res = await app.request('/api/v1/assets/hero', { method: 'DELETE' })
    expect(res.status).toBe(204)
  })

  it('409s with the usage list when a page references the asset', async () => {
    const { app } = buildApp()
    await uploadHero(app)

    // Seed a page referencing "hero" under the site root.
    const fs = await import('node:fs/promises')
    await fs.mkdir(join(testDir, 'pages/home'), { recursive: true })
    await fs.writeFile(
      join(testDir, 'pages/home/page.json'),
      JSON.stringify({
        template: 'page-default',
        route: '/',
        content: { hero: { _asset: 'hero' } },
      }),
    )

    const res = await app.request('/api/v1/assets/hero', { method: 'DELETE' })
    expect(res.status).toBe(409)
    const body = (await res.json()) as {
      code: string
      assetName: string
      refs: Array<{ source: string; path: string; componentPath: string }>
    }
    expect(body.code).toBe('ASSET_IN_USE')
    expect(body.assetName).toBe('hero')
    expect(body.refs).toHaveLength(1)
    expect(body.refs[0]).toMatchObject({
      source: 'page',
      path: 'pages/home/page.json',
      componentPath: 'hero',
    })

    // Asset files are untouched.
    const listRes = await app.request('/api/v1/assets')
    const list = (await listRes.json()) as Array<{ name: string }>
    expect(list.some(a => a.name === 'hero')).toBe(true)
  })

  it('404s when the asset does not exist', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets/nope', { method: 'DELETE' })
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.code).toBe('ASSET_MANIFEST_NOT_FOUND')
  })
})

describe('POST /api/assets/:name/replace-with/:newName', () => {
  async function uploadAsset(app: Hono, name: string) {
    const bytes = await jpegBuffer()
    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: `${name}.jpg`, bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name,
      }),
    })
  }

  it('204s on successful replace + rewrites refs', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    await uploadAsset(app, 'banner')

    // Seed a page that references `hero`.
    const fs = await import('node:fs/promises')
    await fs.mkdir(join(testDir, 'pages/home'), { recursive: true })
    await fs.writeFile(
      join(testDir, 'pages/home/page.json'),
      JSON.stringify({
        template: 'page-default',
        route: '/',
        content: { hero: { _asset: 'hero' } },
      }),
    )

    const res = await app.request('/api/v1/assets/hero/replace-with/banner', { method: 'POST' })
    expect(res.status).toBe(204)

    // Old asset gone.
    const list = (await (await app.request('/api/v1/assets')).json()) as Array<{ name: string }>
    expect(list.map(a => a.name).sort()).toEqual(['banner'])

    // Page now references `banner`.
    const pageJson = JSON.parse(await fs.readFile(join(testDir, 'pages/home/page.json'), 'utf-8'))
    expect(pageJson.content.hero._asset).toBe('banner')
  })

  it('404s when the old asset is missing', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'banner')

    const res = await app.request('/api/v1/assets/ghost/replace-with/banner', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  it('404s when the new asset is missing', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const res = await app.request('/api/v1/assets/hero/replace-with/ghost', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  it('409s with structured body on kind mismatch', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    await uploadAsset(app, 'banner')

    // Tamper with banner's manifest to fake a kind mismatch.
    const fs = await import('node:fs/promises')
    const manifestPath = join(testDir, 'assets/banner.asset.json')
    const m = JSON.parse(await fs.readFile(manifestPath, 'utf-8'))
    m.kind = 'downloadable'
    m.mime = 'application/pdf'
    await fs.writeFile(manifestPath, JSON.stringify(m, null, 2))

    const res = await app.request('/api/v1/assets/hero/replace-with/banner', { method: 'POST' })
    expect(res.status).toBe(409)
    const body = (await res.json()) as {
      code: string
      oldKind: string
      oldMimeCategory: string
      newKind: string
      newMimeCategory: string
    }
    expect(body.code).toBe('ASSET_KIND_MISMATCH')
    expect(body.oldKind).toBe('embedded')
    expect(body.newKind).toBe('downloadable')
    expect(body.oldMimeCategory).toBe('image')
    expect(body.newMimeCategory).toBe('application')
  })
})

describe('POST /api/assets/:name/replace-file', () => {
  async function uploadHero(app: Hono) {
    const res = await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
        name: 'hero',
        alt: 'Sunset',
      }),
    })
    return ((await res.json()) as { manifest: { hash: string } }).manifest
  }

  async function png(width: number, height: number): Promise<Uint8Array> {
    const buf = await sharp({ create: { width, height, channels: 3, background: { r: 1, g: 2, b: 3 } } })
      .png()
      .toBuffer()
    return new Uint8Array(buf)
  }

  function replaceFile(app: Hono, name: string, bytes: Uint8Array, type = 'image/png') {
    return app.request(`/api/v1/assets/${name}/replace-file`, {
      method: 'POST',
      body: multipartForm({ file: { name: 'new.png', bytes, type } }),
    })
  }

  it('200s with the updated summary and the per-use alt count; the page is unchanged', async () => {
    const { app } = buildApp()
    const before = await uploadHero(app)
    const fs = await import('node:fs/promises')
    await fs.mkdir(join(testDir, 'pages/home'), { recursive: true })
    const page = JSON.stringify({
      template: 'page-default',
      route: '/',
      content: { hero: { _asset: 'hero', alt: 'Own' } },
    })
    await fs.writeFile(join(testDir, 'pages/home/page.json'), page)

    const res = await replaceFile(app, 'hero', await png(120, 80))

    expect(res.status).toBe(200)
    const body = AssetReplaceFileResponseSchema.parse(await res.json())
    expect(body.perUseAltCount).toBe(1)
    expect(body.manifest).toMatchObject({ name: 'hero', mime: 'image/png', width: 120, height: 80, alt: 'Sunset' })
    expect(body.manifest.hash).not.toBe(before.hash)
    expect(await fs.readFile(join(testDir, 'pages/home/page.json'), 'utf-8')).toBe(page)
    await expect(fs.access(join(testDir, `assets/hero-${before.hash}.jpg`))).rejects.toThrow()
    await fs.access(join(testDir, `assets/hero-${body.manifest.hash}.png`))
  })

  it('404s when the asset is missing', async () => {
    const { app } = buildApp()
    const res = await replaceFile(app, 'ghost', await png(10, 10))
    expect(res.status).toBe(404)
    expect(((await res.json()) as { code: string }).code).toBe('ASSET_MANIFEST_NOT_FOUND')
  })

  it('409s ASSET_KIND_MISMATCH for a file of another kind, and the asset is unchanged', async () => {
    const { app } = buildApp()
    const before = await uploadHero(app)
    const wav = Buffer.alloc(108)
    wav.write('RIFF', 0)
    wav.writeUInt32LE(100, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(8000, 24)
    wav.writeUInt32LE(8000, 28)
    wav.writeUInt16LE(1, 32)
    wav.writeUInt16LE(8, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(64, 40)

    const res = await replaceFile(app, 'hero', new Uint8Array(wav), 'audio/wav')

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({
      code: 'ASSET_KIND_MISMATCH',
      oldMimeCategory: 'image',
      newMimeCategory: 'audio',
    })
    const after = (await (await app.request('/api/v1/assets/hero')).json()) as { hash: string }
    expect(after.hash).toBe(before.hash)
  })

  it('400s ASSET_ANIMATION_MISMATCH for an animated file when the French version is a still', async () => {
    const { app } = buildApp()
    const before = await uploadHero(app)
    await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', {
      method: 'POST',
      body: multipartForm({ file: { name: 'fr.png', bytes: await png(20, 20), type: 'image/png' } }),
    })
    const gif = await sharp([await gifFrame(255), await gifFrame(0)], { join: { animated: true } })
      .gif()
      .toBuffer()

    const res = await replaceFile(app, 'hero', new Uint8Array(gif), 'image/gif')

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({
      code: 'ASSET_ANIMATION_MISMATCH',
      versions: ['fr'],
      uploadAnimated: true,
    })
    const after = (await (await app.request('/api/v1/assets/hero')).json()) as { hash: string }
    expect(after.hash).toBe(before.hash)
  })

  it('400s when the file field is missing', async () => {
    const { app } = buildApp()
    await uploadHero(app)
    const res = await app.request('/api/v1/assets/hero/replace-file', {
      method: 'POST',
      body: multipartForm({ other: 'x' }),
    })
    await expectBadRequest(res, 'Missing or invalid "file" field')
  })
})

describe('POST /api/assets/:name/rename-to/:newName', () => {
  async function uploadAsset(app: Hono, name: string) {
    const bytes = await jpegBuffer()
    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: `${name}.jpg`, bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name,
      }),
    })
  }

  it('204s on successful rename + rewrites refs', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const fs = await import('node:fs/promises')
    await fs.mkdir(join(testDir, 'pages/home'), { recursive: true })
    await fs.writeFile(
      join(testDir, 'pages/home/page.json'),
      JSON.stringify({
        template: 'page-default',
        route: '/',
        content: { hero: { _asset: 'hero' } },
      }),
    )

    const res = await app.request('/api/v1/assets/hero/rename-to/banner', { method: 'POST' })
    expect(res.status).toBe(204)

    // Old name gone, new name lives.
    const list = (await (await app.request('/api/v1/assets')).json()) as Array<{ name: string }>
    expect(list.map(a => a.name).sort()).toEqual(['banner'])

    // Page now references `banner`.
    const pageJson = JSON.parse(await fs.readFile(join(testDir, 'pages/home/page.json'), 'utf-8'))
    expect(pageJson.content.hero._asset).toBe('banner')
  })

  it('404s when the source asset is missing', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets/ghost/rename-to/banner', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  it('409s with structured body on name collision', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    await uploadAsset(app, 'banner')

    const res = await app.request('/api/v1/assets/hero/rename-to/banner', { method: 'POST' })
    expect(res.status).toBe(409)
    const body = (await res.json()) as { code: string; newName: string }
    expect(body.code).toBe('ASSET_NAME_COLLISION')
    expect(body.newName).toBe('banner')
  })
})

describe('POST /api/assets/:name/locale-bytes', () => {
  async function uploadAsset(app: Hono, name: string) {
    const bytes = await jpegBuffer()
    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: `${name}.jpg`, bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name,
      }),
    })
  }

  it('201s on successful locale-bytes upload', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const overrideBytes = await jpegBuffer()
    const res = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', {
      method: 'POST',
      body: multipartForm({ file: { name: 'hero.jpg', bytes: new Uint8Array(overrideBytes), type: 'image/jpeg' } }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { manifest: { name: string; hash: string }; bytesPath: string }
    expect(body.manifest.name).toBe('hero')
    expect(body.bytesPath.endsWith('.fr.jpg')).toBe(true)
  })

  it('returns the animation fields of an animated language version', async () => {
    const { app } = buildApp()
    const bytes = await sharp([await gifFrame(255), await gifFrame(0)], { join: { animated: true } })
      .gif({ delay: [100, 100] })
      .toBuffer()
    const file = { name: 'spinner.gif', bytes: new Uint8Array(bytes), type: 'image/gif' }
    await app.request('/api/v1/assets', { method: 'POST', body: multipartForm({ file, name: 'spinner' }) })

    const res = await app.request('/api/v1/assets/spinner/locale-bytes?locale=fr', {
      method: 'POST',
      body: multipartForm({ file }),
    })

    expect(res.status).toBe(201)
    const { manifest } = LocaleBytesUploadResponseSchema.parse(await res.json())
    expect(manifest).toMatchObject({
      animated: true,
      frames: 2,
      duration: 200,
      poster: `spinner-${manifest.hash}.fr-poster.png`,
    })
  })

  it('400s when no selector is provided', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const res = await app.request('/api/v1/assets/hero/locale-bytes', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
      }),
    })
    expect(res.status).toBe(400)
  })

  it('400s when the file field is missing', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    const res = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', {
      method: 'POST',
      body: multipartForm({ name: 'hero' }),
    })
    expect(res.status).toBe(400)
    await expectBadRequest(res, 'Missing or invalid "file" field')
  })

  it('400s on invalid locale code', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    const res = await app.request('/api/v1/assets/hero/locale-bytes?locale=NOT-A-LOCALE-FORMAT', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
      }),
    })
    expect(res.status).toBe(400)
  })

  it('404s when the asset does not exist', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets/ghost/locale-bytes?locale=fr', {
      method: 'POST',
      body: multipartForm({
        file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
      }),
    })
    expect(res.status).toBe(404)
  })

  it('400s with ASSET_ANIMATION_MISMATCH for an animated version of a still image', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    const bytes = await sharp([await gifFrame(255), await gifFrame(0)], { join: { animated: true } })
      .gif()
      .toBuffer()

    const res = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', {
      method: 'POST',
      body: multipartForm({ file: { name: 'hero.gif', bytes: new Uint8Array(bytes), type: 'image/gif' } }),
    })

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({
      code: 'ASSET_ANIMATION_MISMATCH',
      defaultAnimated: false,
      uploadAnimated: true,
    })
  })
})

describe('DELETE /api/assets/:name/locale-bytes', () => {
  async function uploadAsset(app: Hono, name: string) {
    const bytes = await jpegBuffer()
    await app.request('/api/v1/assets', {
      method: 'POST',
      body: multipartForm({
        file: { name: `${name}.jpg`, bytes: new Uint8Array(bytes), type: 'image/jpeg' },
        name,
      }),
    })
  }

  async function uploadOverride(app: Hono, name: string, locale: string) {
    const bytes = await jpegBuffer()
    return app.request(`/api/v1/assets/${name}/locale-bytes?locale=${locale}`, {
      method: 'POST',
      body: multipartForm({ file: { name: `${name}.jpg`, bytes: new Uint8Array(bytes), type: 'image/jpeg' } }),
    })
  }

  it('204s on successful override removal', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    await uploadOverride(app, 'hero', 'fr')

    const res = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', { method: 'DELETE' })
    expect(res.status).toBe(204)
  })

  it('400s when no selector is provided', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets/hero/locale-bytes', { method: 'DELETE' })
    expect(res.status).toBe(400)
  })

  it('404s when the override does not exist', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    const res = await app.request('/api/v1/assets/hero/locale-bytes?locale=fr', { method: 'DELETE' })
    expect(res.status).toBe(404)
  })
})

describe('PATCH /api/assets/:name', () => {
  async function uploadAsset(app: Hono, name: string, alt: string | null = null) {
    const bytes = await jpegBuffer()
    const form = multipartForm({
      file: { name: `${name}.jpg`, bytes: new Uint8Array(bytes), type: 'image/jpeg' },
      name,
    })
    if (alt !== null) form.set('alt', alt)
    await app.request('/api/v1/assets', { method: 'POST', body: form })
  }

  it('200s with the updated summary on alt change', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: 'Mountain sunset' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { manifest: { alt: string } }
    expect(body.manifest.alt).toBe('Mountain sunset')
  })

  it('treats explicit null as "clear alt" (three-state model)', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero', 'starts with text')

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: null }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { manifest: { alt: string | null } }
    expect(body.manifest.alt).toBeNull()
  })

  it('treats empty string as "decorative"', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: '' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { manifest: { alt: string | null } }
    expect(body.manifest.alt).toBe('')
  })

  it('400s when alt is not string|null', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: 42 }),
    })
    expect(res.status).toBe(400)
    await expectBadRequest(res, 'alt must be string or null')
  })

  it('400s on non-JSON body', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    })
    expect(res.status).toBe(400)
  })

  it('404s when the asset does not exist', async () => {
    const { app } = buildApp()
    const res = await app.request('/api/v1/assets/ghost', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: 'x' }),
    })
    expect(res.status).toBe(404)
  })

  it('returns updated overrideLocales/themes alongside the patch', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: 'description' }),
    })
    const body = (await res.json()) as { manifest: { overrideLocales: string[]; overrideThemes: string[] } }
    expect(body.manifest.overrideLocales).toEqual([])
    expect(body.manifest.overrideThemes).toEqual([])
  })

  it('reports each override locale and theme once', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero')
    // Two slices share the `fr` locale; the summary lists it once.
    for (const query of ['locale=fr', 'locale=fr&theme=dark']) {
      const up = await app.request(`/api/v1/assets/hero/locale-bytes?${query}`, {
        method: 'POST',
        body: multipartForm({
          file: { name: 'hero.jpg', bytes: new Uint8Array(await jpegBuffer()), type: 'image/jpeg' },
        }),
      })
      expect(up.status).toBe(201)
    }

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: 'description' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { manifest: { overrideLocales: string[]; overrideThemes: string[] } }
    expect(body.manifest.overrideLocales).toEqual(['fr'])
    expect(body.manifest.overrideThemes).toEqual(['dark'])
  })

  it('empty patch is a no-op (200 with current summary)', async () => {
    const { app } = buildApp()
    await uploadAsset(app, 'hero', 'preserved')

    const res = await app.request('/api/v1/assets/hero', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { manifest: { alt: string | null } }
    expect(body.manifest.alt).toBe('preserved')
  })

  describe('focalPoint patches', () => {
    it('200s with the updated focalPoint', async () => {
      const { app } = buildApp()
      await uploadAsset(app, 'hero')

      const res = await app.request('/api/v1/assets/hero', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ focalPoint: { x: 0.3, y: 0.7 } }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { manifest: { focalPoint?: { x: number; y: number } } }
      expect(body.manifest.focalPoint).toEqual({ x: 0.3, y: 0.7 })
    })

    it('200s with focalPoint cleared on null', async () => {
      const { app } = buildApp()
      await uploadAsset(app, 'hero')
      // Set it first.
      await app.request('/api/v1/assets/hero', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ focalPoint: { x: 0.5, y: 0.5 } }),
      })
      // Clear.
      const res = await app.request('/api/v1/assets/hero', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ focalPoint: null }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { manifest: { focalPoint?: { x: number; y: number } } }
      expect(body.manifest.focalPoint).toBeUndefined()
    })

    it.each([
      { x: -0.1, y: 0.5 },
      { x: 2.5, y: 0.5 },
      { x: 0.5, y: -0.1 },
      { x: 0.5, y: 1.5 },
    ])('400s when focalPoint %o is out of [0, 1]', async focalPoint => {
      const { app } = buildApp()
      await uploadAsset(app, 'hero')

      const res = await app.request('/api/v1/assets/hero', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ focalPoint }),
      })
      expect(res.status).toBe(400)
      await expectBadRequest(res, 'focalPoint x and y must be in [0, 1]')
    })

    // The range is inclusive: the edges of the image are valid focal points.
    it.each([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ])('accepts the boundary focalPoint %o', async focalPoint => {
      const { app } = buildApp()
      await uploadAsset(app, 'hero')

      const res = await app.request('/api/v1/assets/hero', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ focalPoint }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { manifest: { focalPoint?: { x: number; y: number } } }
      expect(body.manifest.focalPoint).toEqual(focalPoint)
    })

    it.each([
      ['a string', 'not an object'],
      ['x not a number', { x: '0.5', y: 0.5 }],
      ['y not a number', { x: 0.5, y: '0.5' }],
      ['neither coordinate a number', { x: 'a', y: 'b' }],
    ])('400s when focalPoint is malformed (%s)', async (_label, focalPoint) => {
      const { app } = buildApp()
      await uploadAsset(app, 'hero')

      const res = await app.request('/api/v1/assets/hero', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ focalPoint }),
      })
      expect(res.status).toBe(400)
      await expectBadRequest(res, 'focalPoint must be { x: number, y: number } or null')
    })

    it('combined alt + focalPoint patch in one request', async () => {
      const { app } = buildApp()
      await uploadAsset(app, 'hero')

      const res = await app.request('/api/v1/assets/hero', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alt: 'Mountains', focalPoint: { x: 0.6, y: 0.4 } }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        manifest: { alt: string | null; focalPoint?: { x: number; y: number } }
      }
      expect(body.manifest.alt).toBe('Mountains')
      expect(body.manifest.focalPoint).toEqual({ x: 0.6, y: 0.4 })
    })
  })
})
