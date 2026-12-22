/**
 * An asset change re-checks every page and every fragment, in every language
 * (#1989). Fragments use assets too (`alt-required` runs on them in the
 * background scan), so an edit to an image's alt text can change a fragment's
 * issues as well as a page's.
 */
import { describe, expect, it } from 'vitest'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMemoryCache } from '../src/cache/memory.js'
import { createContentRoot } from '../src/content-root.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { allFragmentEntries, allPageEntries, loadSite, type Site } from '../src/site-loader.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { createValidationScanner } from '../src/validation/scanner.js'
import type { Validator } from '../src/validation/types.js'
import { altRequired } from '../src/validation/validators/alt-required.js'
import type { FragmentManifest } from '../src/types.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterManifest, starterTargetDir, starterTemplatesDir } from './_helpers/starter.js'

async function starterSite(): Promise<Site> {
  return loadSite({
    siteDir: starterTargetDir,
    storage: createFilesystemProvider(),
    templatesDir: starterTemplatesDir,
    manifest: await starterManifest(),
  })
}

/** Records the path of every item the background scan checks. */
function recorder(): { validator: Validator; seen: Set<string> } {
  const seen = new Set<string>()
  const validator: Validator = {
    source: 'gazetta',
    name: 'path-recorder',
    stages: ['background'] as const,
    defaultSeverity: () => 'info',
    async validate({ scope }) {
      if (scope.kind === 'background') seen.add(scope.item.itemPath)
      return []
    },
  }
  return { validator, seen }
}

describe('rescan after an asset change', () => {
  it('re-checks fragments and their translations, not only pages', async () => {
    const site = await starterSite()
    const { validator, seen } = recorder()
    const scanner = createValidationScanner({
      storage: memoryStorage(),
      contentRoot: createContentRoot(memoryStorage()),
      registry: createValidatorRegistry([validator]),
      cache: createMemoryCache(),
      siteOptions: { templatesDir: starterTemplatesDir, manifest: site.manifest },
      loadSiteImpl: async () => site,
    })

    await scanner.rescan({ kind: 'asset', name: 'logo' })

    const header = site.fragments.get('header')!
    expect(seen).toContain(`${header.dir}/fragment.json`)
    expect(seen).toContain(`${header.dir}/fragment.fr.json`)

    const expected = new Set([
      ...allPageEntries(site).map(e => `${e.page.dir}/${e.locale ? `page.${e.locale}.json` : 'page.json'}`),
      ...allFragmentEntries(site).map(
        e => `${e.fragment.dir}/${e.locale ? `fragment.${e.locale}.json` : 'fragment.json'}`,
      ),
    ])
    expect(seen).toEqual(expected)
  }, 30_000)
})

describe('an asset edit reaches the issues of the items that use it', () => {
  const templatesDir = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/templates-altreq')

  /** A fragment, in the default language and French, showing `sunset` in an alt-required field. */
  function siteWithSunsetCard(): Site {
    const card: FragmentManifest & { dir: string } = {
      template: 'hero',
      content: { image: { _asset: 'sunset' } },
      dir: 'fragments/card',
    }
    return {
      pages: new Map(),
      pageLocales: new Map(),
      fragments: new Map([['card', card]]),
      fragmentLocales: new Map([['card', { default: card, locales: new Map([['fr', { ...card }]]) }]]),
      manifest: { name: 'test', targets: { local: {} } },
      templatesDir,
    } as unknown as Site
  }

  it('clearing the default alt gives the fragment and its French version the issue', async () => {
    const storage = memoryStorage()
    storage.seed({ 'assets/sunset.asset.json': JSON.stringify({ name: 'sunset', kind: 'embedded', alt: 'A sunset' }) })
    const site = siteWithSunsetCard()
    const scanner = createValidationScanner({
      storage,
      contentRoot: createContentRoot(storage),
      registry: createValidatorRegistry([altRequired]),
      cache: createMemoryCache(),
      siteOptions: { templatesDir, manifest: site.manifest },
      loadSiteImpl: async () => site,
    })
    await scanner.scanAll()
    expect(scanner.allIssues()).toEqual([])

    await storage.writeFile('assets/sunset.asset.json', JSON.stringify({ name: 'sunset', kind: 'embedded', alt: null }))
    await scanner.rescan({ kind: 'asset', name: 'sunset' })

    for (const itemPath of ['fragments/card/fragment.json', 'fragments/card/fragment.fr.json']) {
      expect(scanner.issuesFor(itemPath).map(i => i.validator)).toEqual(['altRequired'])
    }
  })
})
