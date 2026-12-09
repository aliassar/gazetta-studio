/**
 * An asset change re-checks every page and every fragment, in every language
 * (#1989). Fragments use assets too (`alt-required` runs on them in the
 * background scan), so an edit to an image's alt text can change a fragment's
 * issues as well as a page's.
 */
import { describe, expect, it } from 'vitest'
import { createMemoryCache } from '../src/cache/memory.js'
import { createContentRoot } from '../src/content-root.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { allFragmentEntries, allPageEntries, loadSite, type Site } from '../src/site-loader.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { createValidationScanner } from '../src/validation/scanner.js'
import type { Validator } from '../src/validation/types.js'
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
