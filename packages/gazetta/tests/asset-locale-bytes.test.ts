/**
 * Unit tests covering the locale-bytes ingest path:
 *   - enumerateAssetStoragePaths discovers locale + theme overrides on disk
 *   - ingestLocaleBytes writes a locale-bytes override (manifest + bytes + variants)
 *   - removeOverride deletes a single override slice cleanly
 *   - delete cascades through overrides (extra paths picked up by enumeration)
 *   - an animated language version keeps its animation fields and poster
 *   - a language version whose animated flag differs from the default's is refused
 *
 * The full happy-path of default-only ingest is in assets-ingest.test.ts;
 * here we only cover the locale-specific behavior.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { deleteAsset } from '../src/assets/delete.js'
import { enumerateAssetStoragePaths } from '../src/assets/asset-paths.js'
import { ingestAsset } from '../src/assets/ingest.js'
import { ingestLocaleBytes } from '../src/assets/ingest-locale.js'
import { readManifest } from '../src/assets/manifest.js'
import { removeOverride } from '../src/assets/remove-override.js'
import { resolveAssetRefs } from '../src/assets/resolve.js'
import { AssetAnimationMismatchError, AssetManifestNotFoundError } from '../src/assets/errors.js'
import { buildSelector } from '../src/schema/dimensions.js'
import { createContentRoot } from '../src/content-root.js'
import { createHistoryProvider } from '../src/history-provider.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import type { ResolvedLocales } from '../src/locale.js'
import { tempDir } from './_helpers/temp.js'

const testDir = tempDir('locale-bytes-test-' + Date.now())

async function jpeg(width = 16, height = 16): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } },
  })
    .jpeg()
    .toBuffer()
}

async function png(width = 16, height = 16): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer()
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })
}

async function seedDefaultAsset(name: string) {
  const storage = createFilesystemProvider(testDir)
  const bytes = await jpeg()
  return ingestAsset({
    storage,
    assetsRoot: 'assets',
    bytes: streamOf(new Uint8Array(bytes)),
    requestedName: name,
    alt: null,
    uploadedBy: '',
  })
}

beforeEach(async () => {
  await mkdir(testDir, { recursive: true })
})

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true })
})

describe('ingestLocaleBytes', () => {
  it('writes a locale manifest, bytes, and variants for an existing default asset', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')

    const overrideBytes = await jpeg(20, 20) // different dims to confirm per-locale dims
    const result = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(overrideBytes)),
    })

    // Locale manifest exists.
    expect(existsSync(join(testDir, 'assets/hero.asset.fr.json'))).toBe(true)
    // Locale bytes exist at {name}-{hash}.{locale}.{ext}.
    expect(existsSync(join(testDir, `assets/hero-${result.manifest.hash}.fr.jpg`))).toBe(true)

    // Default is unaffected.
    const defaultManifest = await readManifest(storage, 'assets', 'hero')
    expect(defaultManifest.name).toBe('hero')
    expect(existsSync(join(testDir, 'assets/hero.asset.json'))).toBe(true)

    // Override manifest carries its own dims.
    expect(result.manifest.width).toBe(20)
    expect(result.manifest.height).toBe(20)
    expect(result.manifest.size).toBe(overrideBytes.byteLength)
  })

  it('allows MIME variation within the same kind category (jpeg default + png override)', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')

    const result = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(await png())),
    })

    expect(result.manifest.mime).toBe('image/png')
    // Default is still jpeg.
    expect((await readManifest(storage, 'assets', 'hero')).mime).toBe('image/jpeg')
  })

  it('throws AssetManifestNotFoundError when default asset is missing', async () => {
    const storage = createFilesystemProvider(testDir)
    await expect(
      ingestLocaleBytes({
        storage,
        assetsRoot: 'assets',
        assetName: 'ghost',
        selector: buildSelector({ locale: 'fr' })!,
        bytes: streamOf(new Uint8Array(await jpeg())),
      }),
    ).rejects.toBeInstanceOf(AssetManifestNotFoundError)
  })

  it('records ONE history revision spanning the override write', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
      history,
      contentRoot,
      author: 'alice',
    })

    // Baseline + the locale upload = 2.
    const list = await history.listRevisions()
    expect(list).toHaveLength(2)
    expect(list[0].author).toBe('alice')
    expect(list[0].message).toMatch(/Upload hero override/)
  })
})

describe('enumerateAssetStoragePaths', () => {
  it('returns empty overrides when no locale variants exist', async () => {
    const storage = createFilesystemProvider(testDir)
    const { manifest } = await seedDefaultAsset('hero')

    const paths = await enumerateAssetStoragePaths(storage, 'assets', manifest)
    expect(paths.overrides).toEqual([])
    expect(paths.defaultManifest).toBe('assets/hero.asset.json')
  })

  it('discovers a locale-bytes override on disk', async () => {
    const storage = createFilesystemProvider(testDir)
    const { manifest } = await seedDefaultAsset('hero')
    await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    const paths = await enumerateAssetStoragePaths(storage, 'assets', manifest)
    expect(paths.overrides).toHaveLength(1)
    const override = paths.overrides[0]!
    expect(override.selector.get('locale')).toBe('fr')
    expect(override.manifest).toBe('assets/hero.asset.fr.json')
    expect(override.bytes).not.toBeNull()
    expect(override.bytes!.endsWith('.fr.jpg')).toBe(true)
  })

  it('sorts overrides deterministically by selector', async () => {
    const storage = createFilesystemProvider(testDir)
    const { manifest } = await seedDefaultAsset('hero')

    // Land overrides in non-alphabetical order to test the sort.
    await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
    })
    await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'ar' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
    })
    await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'de' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    const paths = await enumerateAssetStoragePaths(storage, 'assets', manifest)
    const locales = paths.overrides.map(s => s.selector.get('locale'))
    expect(locales).toEqual(['ar', 'de', 'fr'])
  })

  it('returns empty overrides when the assets dir does not exist', async () => {
    const storage = createFilesystemProvider(testDir)
    const { manifest } = await seedDefaultAsset('hero')
    // Fresh manifest with a different name → readDir on missing path
    // shouldn't throw, returns empty.
    const fakeManifest = { ...manifest, name: 'ghost' }
    const paths = await enumerateAssetStoragePaths(storage, 'nonexistent-root', fakeManifest)
    expect(paths.overrides).toEqual([])
  })
})

describe('removeOverride', () => {
  it('removes the locale manifest, bytes, and variants of one override', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')
    const overrideResult = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    expect(existsSync(join(testDir, 'assets/hero.asset.fr.json'))).toBe(true)
    expect(existsSync(join(testDir, overrideResult.bytesPath))).toBe(true)

    await removeOverride({
      storage,
      assetsRoot: 'assets',
      siteDir: '',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
    })

    // Override gone.
    expect(existsSync(join(testDir, 'assets/hero.asset.fr.json'))).toBe(false)
    expect(existsSync(join(testDir, overrideResult.bytesPath))).toBe(false)
    // Default still present.
    expect(existsSync(join(testDir, 'assets/hero.asset.json'))).toBe(true)
  })

  it('throws AssetManifestNotFoundError when the override does not exist', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')

    await expect(
      removeOverride({
        storage,
        assetsRoot: 'assets',
        siteDir: '',
        assetName: 'hero',
        selector: buildSelector({ locale: 'fr' })!,
      }),
    ).rejects.toBeInstanceOf(AssetManifestNotFoundError)
  })

  it('records ONE history revision for the removal', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')
    await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    await removeOverride({
      storage,
      assetsRoot: 'assets',
      siteDir: '',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      history,
      contentRoot,
      author: 'alice',
    })

    const list = await history.listRevisions()
    expect(list).toHaveLength(2)
    expect(list[0].author).toBe('alice')
    expect(list[0].message).toMatch(/Remove hero override/)
  })
})

describe('deleteAsset cascades through overrides', () => {
  it('removes locale-bytes overrides when the default asset is deleted', async () => {
    const storage = createFilesystemProvider(testDir)
    const { bytesPath } = await seedDefaultAsset('hero')
    const overrideResult = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: buildSelector({ locale: 'fr' })!,
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    await deleteAsset({
      storage,
      assetsRoot: 'assets',
      siteDir: '',
      assetName: 'hero',
    })

    expect(existsSync(join(testDir, bytesPath))).toBe(false)
    expect(existsSync(join(testDir, 'assets/hero.asset.json'))).toBe(false)
    expect(existsSync(join(testDir, overrideResult.bytesPath))).toBe(false)
    expect(existsSync(join(testDir, 'assets/hero.asset.fr.json'))).toBe(false)
  })
})

describe('language versions keep their metadata', () => {
  const fr = () => buildSelector({ locale: 'fr' })!
  const frPath = () => join(testDir, 'assets/hero.asset.fr.json')
  const readFr = async () => JSON.parse(await readFile(frPath(), 'utf8')) as Record<string, unknown>

  it('uploading French bytes keeps the alt the French manifest already had', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')
    await writeFile(frPath(), JSON.stringify({ version: 1, name: 'hero', alt: 'Coucher', title: 'Titre' }))

    const result = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: fr(),
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    const written = await readFr()
    expect(written.alt).toBe('Coucher')
    expect(written.title).toBe('Titre')
    expect(written.hash).toBe(result.manifest.hash)
  })

  it('uploading French bytes again replaces the old byte fields', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')
    const first = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: fr(),
      bytes: streamOf(new Uint8Array(await jpeg(16, 16))),
    })
    const second = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: fr(),
      bytes: streamOf(new Uint8Array(await png(24, 24))),
    })

    expect(second.manifest.hash).not.toBe(first.manifest.hash)
    const written = await readFr()
    expect(written).toMatchObject({ hash: second.manifest.hash, mime: 'image/png', width: 24, height: 24 })
  })

  it('removing French bytes keeps a manifest that still holds alt, without byte fields', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')
    await writeFile(frPath(), JSON.stringify({ version: 1, name: 'hero', alt: 'Coucher' }))
    const result = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: fr(),
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    await removeOverride({ storage, assetsRoot: 'assets', siteDir: '', assetName: 'hero', selector: fr() })

    expect(existsSync(join(testDir, result.bytesPath))).toBe(false)
    expect(await readFr()).toEqual({ version: 1, name: 'hero', alt: 'Coucher' })
  })

  it('removing French bytes deletes a manifest that held only bytes', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedDefaultAsset('hero')
    await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: fr(),
      bytes: streamOf(new Uint8Array(await jpeg())),
    })

    await removeOverride({ storage, assetsRoot: 'assets', siteDir: '', assetName: 'hero', selector: fr() })

    expect(existsSync(frPath())).toBe(false)
  })
})

describe('animated language versions', () => {
  // Hand-crafted 2-frame animated GIF, 1×1 pixels, 100ms per frame (same
  // bytes as assets-ingest.test.ts).
  const ANIMATED_GIF_BYTES = Buffer.from(
    'GIF89a' +
      '\x01\x00\x01\x00' +
      '\x80\x00\x00' +
      '\x00\x00\x00\xff\x00\x00' +
      '\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00' +
      '\x21\xf9\x04\x00\x0a\x00\x00\x00' +
      '\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00' +
      '\x02\x02\x44\x01\x00' +
      '\x21\xf9\x04\x00\x0a\x00\x00\x00' +
      '\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00' +
      '\x02\x02\x4c\x01\x00' +
      '\x3b',
    'binary',
  )
  const locales: ResolvedLocales = {
    supported: ['en', 'fr'],
    default: 'en',
    defaultPrefix: false,
    detection: false,
    fallbacks: {},
  }
  const fr = () => buildSelector({ locale: 'fr' })!
  const frPath = () => join(testDir, 'assets/hero.asset.fr.json')

  async function uploadFr(bytes: Uint8Array) {
    return ingestLocaleBytes({
      storage: createFilesystemProvider(testDir),
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: fr(),
      bytes: streamOf(bytes),
    })
  }

  async function resolveHero(locale?: string) {
    const out = (await resolveAssetRefs(
      { pic: { _asset: 'hero' } },
      { storage: createFilesystemProvider(testDir), assetsRoot: 'assets', locale, locales },
    )) as Record<string, { url: string; animated: boolean; duration: number | null; poster: string | null }>
    return out.pic!
  }

  async function seedAnimatedDefault() {
    return ingestAsset({
      storage: createFilesystemProvider(testDir),
      assetsRoot: 'assets',
      bytes: streamOf(new Uint8Array(ANIMATED_GIF_BYTES)),
      requestedName: 'hero',
      alt: null,
      uploadedBy: '',
    })
  }

  it('uploading an animated GIF as the French version resolves as animated with a poster', async () => {
    const def = await seedAnimatedDefault()
    const result = await uploadFr(new Uint8Array(ANIMATED_GIF_BYTES))

    const poster = `hero-${result.manifest.hash}.fr-poster.png`
    expect(result.manifest).toMatchObject({ animated: true, frames: 2, duration: 200, poster, variants: [] })
    expect(JSON.parse(await readFile(frPath(), 'utf-8'))).toMatchObject({ animated: true, poster })
    expect(existsSync(join(testDir, `assets/${poster}`))).toBe(true)

    const french = await resolveHero('fr')
    expect(french.url).toBe(`/assets/hero-${result.manifest.hash}.fr.gif`)
    expect(french.animated).toBe(true)
    expect(french.duration).toBe(200)
    expect(french.poster).toBe(`/assets/${poster}`)

    // English keeps the default's own poster.
    const english = await resolveHero()
    expect(english.animated).toBe(true)
    expect(english.poster).toBe(`/assets/hero-${def.manifest.hash}-poster.png`)
  })

  it("removing the French version leaves the default's poster in place", async () => {
    const storage = createFilesystemProvider(testDir)
    const def = await seedAnimatedDefault()
    const defaultPoster = `hero-${def.manifest.hash}-poster.png`
    const result = await uploadFr(new Uint8Array(ANIMATED_GIF_BYTES))
    // Same bytes, so same hash: the two posters differ only by the selector suffix.
    expect(result.manifest.poster).toBe(`hero-${def.manifest.hash}.fr-poster.png`)

    await removeOverride({ storage, assetsRoot: 'assets', siteDir: '', assetName: 'hero', selector: fr() })

    expect(existsSync(join(testDir, `assets/${defaultPoster}`))).toBe(true)
    expect((await resolveHero('fr')).poster).toBe(`/assets/${defaultPoster}`)
  })

  it('records the French poster in the upload revision', async () => {
    const storage = createFilesystemProvider(testDir)
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    await seedAnimatedDefault()

    const result = await ingestLocaleBytes({
      storage,
      assetsRoot: 'assets',
      assetName: 'hero',
      selector: fr(),
      bytes: streamOf(new Uint8Array(ANIMATED_GIF_BYTES)),
      history,
      contentRoot,
    })

    const list = await history.listRevisions()
    const upload = await history.readRevision(list[0]!.id)
    expect(Object.keys(upload.snapshot)).toContain(`assets/${result.manifest.poster}`)
  })

  it('refuses an animated French version of a still image and writes nothing', async () => {
    await seedDefaultAsset('hero')
    const before = await readdir(join(testDir, 'assets'))

    const err = await uploadFr(new Uint8Array(ANIMATED_GIF_BYTES)).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(AssetAnimationMismatchError)
    expect(err).toMatchObject({ httpStatus: 400, defaultAnimated: false, uploadAnimated: true })
    expect(await readdir(join(testDir, 'assets'))).toEqual(before)
  })

  it('refuses a still French version of an animated image and keeps the one already there', async () => {
    await seedAnimatedDefault()
    await uploadFr(new Uint8Array(ANIMATED_GIF_BYTES))
    const before = await readdir(join(testDir, 'assets'))
    const manifest = await readFile(frPath(), 'utf-8')

    const err = await uploadFr(new Uint8Array(await png(24, 24))).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(AssetAnimationMismatchError)
    expect(err).toMatchObject({ httpStatus: 400, defaultAnimated: true, uploadAnimated: false })
    expect(await readdir(join(testDir, 'assets'))).toEqual(before)
    expect(await readFile(frPath(), 'utf-8')).toBe(manifest)
  })

  it('reports a broken animated file as broken, not as a still', async () => {
    await seedAnimatedDefault()
    const bytes = new Uint8Array(ANIMATED_GIF_BYTES.subarray(0, 30))

    await expect(uploadFr(bytes)).rejects.toMatchObject({ code: 'ASSET_VARIANT_GENERATION_FAILED' })
  })

  it('uploading a still over an animated French version drops the animation fields', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedAnimatedDefault()
    const animated = await uploadFr(new Uint8Array(ANIMATED_GIF_BYTES))
    expect(animated.manifest.animated).toBe(true)
    expect(animated.manifest.poster).toBeTruthy()
    // Replace refuses this mix now; assets from before that check can still have it.
    const defaultPath = join(testDir, 'assets/hero.asset.json')
    const {
      animated: _a,
      frames: _f,
      duration: _d,
      poster: _p,
      ...still
    } = await readManifest(storage, 'assets', 'hero')
    await writeFile(defaultPath, JSON.stringify(still))
    await uploadFr(new Uint8Array(await png(24, 24)))

    const written = JSON.parse(await readFile(frPath(), 'utf-8'))
    expect(written.mime).toBe('image/png')
    expect(written).not.toHaveProperty('animated')
    expect(written).not.toHaveProperty('frames')
    expect(written).not.toHaveProperty('duration')
    expect(written).not.toHaveProperty('poster')
    expect((await resolveHero('fr')).animated).toBe(false)
  })

  it('removing animated French bytes deletes the poster and keeps only the metadata', async () => {
    const storage = createFilesystemProvider(testDir)
    await seedAnimatedDefault()
    await writeFile(frPath(), JSON.stringify({ version: 1, name: 'hero', alt: 'Chargement' }))
    const result = await uploadFr(new Uint8Array(ANIMATED_GIF_BYTES))
    expect(existsSync(join(testDir, `assets/${result.manifest.poster}`))).toBe(true)

    await removeOverride({ storage, assetsRoot: 'assets', siteDir: '', assetName: 'hero', selector: fr() })

    expect(existsSync(join(testDir, `assets/${result.manifest.poster}`))).toBe(false)
    expect(JSON.parse(await readFile(frPath(), 'utf-8'))).toEqual({ version: 1, name: 'hero', alt: 'Chargement' })
  })
})
