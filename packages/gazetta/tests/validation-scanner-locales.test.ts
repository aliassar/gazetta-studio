/**
 * The background scanner checks each language version against its own
 * manifest and its own rendered HTML (#1921, design-validation.md, Locale
 * check: "Locale-variant manifests are validated as their own item").
 *
 * Before the fix the scan built page items without a locale, so every
 * translation was rendered (and HTML-checked) as the default-language page,
 * and a save of a translation rescanned it with the default-language manifest.
 */
import { describe, expect, it } from 'vitest'
import { createMemoryCache } from '../src/cache/memory.js'
import { createContentRoot } from '../src/content-root.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { loadSite, type Site } from '../src/site-loader.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { createValidationScanner } from '../src/validation/scanner.js'
import type { FragmentManifest, PageManifest } from '../src/types.js'
import type { Validator } from '../src/validation/types.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterManifest, starterTargetDir, starterTemplatesDir } from './_helpers/starter.js'

/** The starter's home page and its French version, with the header fragment in both languages. */
async function homeInTwoLanguages(): Promise<Site> {
  const site = await loadSite({
    siteDir: starterTargetDir,
    storage: createFilesystemProvider(),
    templatesDir: starterTemplatesDir,
    manifest: await starterManifest(),
  })
  const home = site.pages.get('home')!
  const homeLocales = site.pageLocales.get('home')!
  const header = site.fragments.get('header')!
  const headerLocales = site.fragmentLocales.get('header')!
  const footer = site.fragments.get('footer')!
  const footerLocales = site.fragmentLocales.get('footer')!
  // Keep the scan short: one page, the fragments it renders, French only.
  site.pages.clear()
  site.pageLocales.clear()
  site.fragments.clear()
  site.fragmentLocales.clear()
  site.pages.set('home', home)
  site.pageLocales.set('home', { default: home, locales: new Map([['fr', homeLocales.locales.get('fr')!]]) })
  site.fragments.set('header', header)
  site.fragmentLocales.set('header', {
    default: header,
    locales: new Map([['fr', headerLocales.locales.get('fr')!]]),
  })
  site.fragments.set('footer', footer)
  site.fragmentLocales.set('footer', {
    default: footer,
    locales: new Map([['fr', footerLocales.locales.get('fr')!]]),
  })
  return site
}

interface Seen {
  manifest: PageManifest | FragmentManifest
  html: string | null
}

/** Records, per item path, the manifest and rendered HTML each scanned item was checked with. */
function recorder(): { validator: Validator; seen: Map<string, Seen[]> } {
  const seen = new Map<string, Seen[]>()
  const validator: Validator = {
    source: 'gazetta',
    name: 'locale-recorder',
    stages: ['background'] as const,
    defaultSeverity: () => 'info',
    async validate({ scope, renderedOutput }) {
      if (scope.kind !== 'background') return []
      const html = (await renderedOutput?.htmlFor(scope.item)) ?? null
      const list = seen.get(scope.item.itemPath) ?? []
      list.push({ manifest: scope.manifest, html })
      seen.set(scope.item.itemPath, list)
      return []
    },
  }
  return { validator, seen }
}

function scannerFor(site: Site, validator: Validator) {
  return createValidationScanner({
    storage: memoryStorage(),
    contentRoot: createContentRoot(memoryStorage()),
    registry: createValidatorRegistry([validator]),
    cache: createMemoryCache(),
    siteOptions: { templatesDir: starterTemplatesDir, manifest: site.manifest },
    loadSiteImpl: async () => site,
  })
}

/** An item's path as the scanner keys it: the manifest file in the item's folder. */
function pathOf(site: Site, kind: 'page' | 'fragment', name: string, locale?: string): string {
  const dir = kind === 'page' ? site.pages.get(name)!.dir : site.fragments.get(name)!.dir
  return `${dir}/${kind}${locale ? `.${locale}` : ''}.json`
}

/** The last time the recorder saw this item. */
function last(seen: Map<string, Seen[]>, itemPath: string): Seen {
  const list = seen.get(itemPath)
  if (!list?.length) throw new Error(`${itemPath} was not scanned`)
  return list[list.length - 1]
}

describe('background scan of language versions', () => {
  it('checks a translation against its own rendered HTML', async () => {
    const site = await homeInTwoLanguages()
    const { validator, seen } = recorder()
    await scannerFor(site, validator).scanAll()

    const fr = last(seen, pathOf(site, 'page', 'home', 'fr'))
    expect(fr.html).toContain('Bienvenue sur Gazetta')
    expect(fr.html).toContain('lang="fr"')
    expect(fr.html).not.toContain('Welcome to Gazetta')

    const en = last(seen, pathOf(site, 'page', 'home'))
    expect(en.html).toContain('Welcome to Gazetta')
    expect(en.html).not.toContain('Bienvenue sur Gazetta')
  }, 30_000)

  it('rescans a saved translation with its own manifest and HTML', async () => {
    const site = await homeInTwoLanguages()
    const { validator, seen } = recorder()
    const scanner = scannerFor(site, validator)
    await scanner.scanAll()

    // A save of page.fr.json, as manifest-save.ts reports it.
    const frPath = pathOf(site, 'page', 'home', 'fr')
    const frManifest = site.pageLocales.get('home')!.locales.get('fr')!
    site.pageLocales.get('home')!.locales.set('fr', {
      ...frManifest,
      metadata: { ...frManifest.metadata, title: 'Accueil modifié' },
    })
    await scanner.rescan({ kind: 'manifest', item: { kind: 'page', name: 'home', locale: 'fr', itemPath: frPath } })

    const fr = last(seen, frPath)
    expect(seen.get(frPath)).toHaveLength(2)
    expect((fr.manifest as PageManifest).metadata?.title).toBe('Accueil modifié')
    expect(fr.html).toContain('Accueil modifié')
  }, 30_000)

  it('rescans every language version of a saved fragment', async () => {
    const site = await homeInTwoLanguages()
    const { validator, seen } = recorder()
    const scanner = scannerFor(site, validator)
    await scanner.scanAll()
    seen.clear()

    // A fragment save names the fragment only, so every language version may have changed.
    const headerLocales = site.fragmentLocales.get('header')!
    const headerEn = site.fragments.get('header')!
    const headerFr = headerLocales.locales.get('fr')!
    const newEn = { ...headerEn, content: { changed: 'en' } }
    site.fragments.set('header', newEn)
    headerLocales.default = newEn
    headerLocales.locales.set('fr', { ...headerFr, content: { changed: 'fr' } })
    await scanner.rescan({ kind: 'fragment', name: 'header' })

    expect(last(seen, pathOf(site, 'fragment', 'header')).manifest.content).toEqual({ changed: 'en' })
    expect(last(seen, pathOf(site, 'fragment', 'header', 'fr')).manifest.content).toEqual({ changed: 'fr' })
  }, 30_000)
})
