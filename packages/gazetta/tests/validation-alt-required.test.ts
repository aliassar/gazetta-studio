/**
 * Integration tests for the altRequired validator.
 *
 * Uses real on-disk template fixtures under `tests/fixtures/templates-altreq/`
 * so the toJSONSchema path is exercised end-to-end. Asset manifests are
 * stubbed via memoryStorage.
 */
import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import type { PageManifest, StorageProvider } from '../src/types.js'
import type { Site } from '../src/site-loader.js'
import { altRequired } from '../src/validation/validators/alt-required.js'
import { memoryStorage as sharedMemoryStorage } from './_helpers/memory-storage.js'

const here = dirname(fileURLToPath(import.meta.url))
const templatesDir = resolve(here, 'fixtures/templates-altreq')

// Thin wrapper over the shared helper — pre-seeds with text entries so
// each test reads "given these manifests on disk, …" without re-explaining
// the mock construction.
function memoryStorage(initial: Record<string, string> = {}): StorageProvider {
  const s = sharedMemoryStorage()
  s.seed(initial)
  return s
}

function buildSite(): Site {
  return {
    pages: new Map(),
    fragments: new Map(),
    pageLocales: new Map(),
    fragmentLocales: new Map(),
    manifest: { name: 'test', targets: { local: {} } } as Site['manifest'],
    templatesDir,
  } as Site
}

const heroPage: PageManifest = {
  template: 'hero',
  content: { image: { _asset: 'sunset' } }, // no per-ref alt
}

const baseInput = (page: PageManifest, storage: StorageProvider) => ({
  stage: 'save-delta' as const,
  site: buildSite(),
  contentRoot: { rootPath: '', join: () => '' } as never,
  storage,
  scope: {
    kind: 'save-delta' as const,
    item: { kind: 'page' as const, name: 'home', itemPath: 'pages/home/page.json' },
    before: null,
    after: page,
  },
})

describe('altRequired validator', () => {
  it('errors when altRequired field has no per-ref alt and no asset alt', async () => {
    const storage = memoryStorage({
      'assets/sunset.asset.json': JSON.stringify({ name: 'sunset', kind: 'embedded', alt: null }),
    })
    const issues = await altRequired.validate(baseInput(heroPage, storage))
    expect(issues).toHaveLength(1)
    expect(issues[0].validator).toBe('altRequired')
    expect(issues[0].severity).toBe('error')
    expect(issues[0].contentPath).toBe('image')
    expect(issues[0].message).toContain('sunset')
  })

  it('passes when per-reference alt is set', async () => {
    const storage = memoryStorage({
      'assets/sunset.asset.json': JSON.stringify({ name: 'sunset', kind: 'embedded', alt: null }),
    })
    const page: PageManifest = {
      template: 'hero',
      content: { image: { _asset: 'sunset', alt: 'a fiery sunset' } },
    }
    const issues = await altRequired.validate(baseInput(page, storage))
    expect(issues).toEqual([])
  })

  it('passes when asset default alt is set', async () => {
    const storage = memoryStorage({
      'assets/sunset.asset.json': JSON.stringify({ name: 'sunset', kind: 'embedded', alt: 'sunset (default)' }),
    })
    const issues = await altRequired.validate(baseInput(heroPage, storage))
    expect(issues).toEqual([])
  })

  it('passes when per-reference alt is empty string (decorative)', async () => {
    const storage = memoryStorage({
      'assets/sunset.asset.json': JSON.stringify({ name: 'sunset', kind: 'embedded', alt: null }),
    })
    const page: PageManifest = {
      template: 'hero',
      content: { image: { _asset: 'sunset', alt: '' } },
    }
    const issues = await altRequired.validate(baseInput(page, storage))
    expect(issues).toEqual([])
  })

  it('does not fire on banner template (no altRequired flag)', async () => {
    const storage = memoryStorage({
      'assets/sunset.asset.json': JSON.stringify({ name: 'sunset', kind: 'embedded', alt: null }),
    })
    const page: PageManifest = {
      template: 'banner',
      content: { image: { _asset: 'sunset' } },
    }
    const issues = await altRequired.validate(baseInput(page, storage))
    expect(issues).toEqual([])
  })

  it('does not fire when content.image is missing entirely', async () => {
    const storage = memoryStorage()
    const page: PageManifest = {
      template: 'hero',
      content: {}, // no image at all
    }
    const issues = await altRequired.validate(baseInput(page, storage))
    expect(issues).toEqual([])
  })

  it('reports each reference in an array field with its own path and asset (#1756)', async () => {
    const page: PageManifest = {
      template: 'gallery',
      content: {
        slides: [
          { image: { _asset: 'one' } },
          { image: { _asset: 'two', alt: 'Two' } },
          { image: { _asset: 'three' } },
        ],
      },
    }
    const issues = await altRequired.validate(baseInput(page, memoryStorage()))
    expect(issues.map(i => [i.contentPath, i.subject])).toEqual([
      ['slides[0].image', 'one'],
      ['slides[2].image', 'three'],
    ])
  })
})

describe('altRequired on inline components and save-delta scope (#1347)', () => {
  const noAlt = () =>
    memoryStorage({
      'assets/sunset.asset.json': JSON.stringify({ name: 'sunset', kind: 'embedded', alt: null }),
    })
  const pageWithHero = (image: Record<string, unknown> | undefined, title = 'Home'): PageManifest => ({
    template: 'banner',
    content: { title },
    components: [{ name: 'hero', template: 'hero', content: image ? { image } : {} }],
  })
  const saveDelta = (before: PageManifest | null, after: PageManifest, storage: StorageProvider) => ({
    ...baseInput(after, storage),
    scope: { ...baseInput(after, storage).scope, before, after },
  })
  const background = (manifest: PageManifest, storage: StorageProvider) => ({
    ...baseInput(manifest, storage),
    stage: 'background' as const,
    scope: {
      kind: 'background' as const,
      item: { kind: 'page' as const, name: 'home', itemPath: 'pages/home/page.json' },
      manifest,
    },
  })

  it('checks a required-alt field on an inline component', async () => {
    const issues = await altRequired.validate(saveDelta(null, pageWithHero({ _asset: 'sunset' }), noAlt()))
    expect(issues.map(i => [i.contentPath, i.field, i.subject])).toEqual([['hero', 'image', 'sunset']])
  })

  it('checks nested inline components in the background scan', async () => {
    const page: PageManifest = {
      template: 'banner',
      components: [
        {
          name: 'columns',
          template: 'banner',
          components: [{ name: 'left', template: 'hero', content: { image: { _asset: 'sunset' } } }],
        },
      ],
    }
    const issues = await altRequired.validate(background(page, noAlt()))
    expect(issues.map(i => [i.contentPath, i.field])).toEqual([['columns/left', 'image']])
  })

  it('save adding the reference to a component fails', async () => {
    const issues = await altRequired.validate(
      saveDelta(pageWithHero(undefined), pageWithHero({ _asset: 'sunset' }), noAlt()),
    )
    expect(issues).toHaveLength(1)
  })

  it('save removing the per-reference alt fails', async () => {
    const issues = await altRequired.validate(
      saveDelta(pageWithHero({ _asset: 'sunset', alt: 'Sunset' }), pageWithHero({ _asset: 'sunset' }), noAlt()),
    )
    expect(issues).toHaveLength(1)
  })

  it('unrelated save to a page that already had the gap succeeds; background still reports it', async () => {
    const storage = noAlt()
    const before = pageWithHero({ _asset: 'sunset' }, 'Old')
    const after = pageWithHero({ _asset: 'sunset' }, 'New')
    expect(await altRequired.validate(saveDelta(before, after, storage))).toEqual([])
    expect(await altRequired.validate(background(after, storage))).toHaveLength(1)
  })

  it('unrelated save on the page itself keeps a pre-existing top-level gap out of the save', async () => {
    const before: PageManifest = { template: 'hero', content: { image: { _asset: 'sunset' } } }
    const after: PageManifest = { ...before, components: [{ name: 'x', template: 'banner', content: {} }] }
    expect(await altRequired.validate(saveDelta(before, after, noAlt()))).toEqual([])
  })

  it('passes a save that shifts an existing gap in an array (Seer on #1962)', async () => {
    const before: PageManifest = { template: 'gallery', content: { slides: [{ image: { _asset: 'one' } }] } }
    const after: PageManifest = {
      template: 'gallery',
      content: { slides: [{ image: { _asset: 'two', alt: 'Two' } }, { image: { _asset: 'one' } }] },
    }
    expect(await altRequired.validate(saveDelta(before, after, memoryStorage()))).toEqual([])
  })
})
