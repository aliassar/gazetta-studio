/**
 * A page's cached issues follow the fragments it uses (#2041). The scanner
 * caches each item's issues by its own manifest; validators also read the
 * fragments the item uses, so deleting, restoring or editing one of them
 * must re-check every page and fragment that uses it, directly or nested.
 */
import { describe, expect, it } from 'vitest'
import { createMemoryCache } from '../src/cache/memory.js'
import { createContentRoot } from '../src/content-root.js'
import type { Site } from '../src/site-loader.js'
import type { FragmentManifest, PageManifest } from '../src/types.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { createValidationScanner } from '../src/validation/scanner.js'
import type { Validator } from '../src/validation/types.js'
import { referencedFragmentExists } from '../src/validation/validators/referenced-fragment-exists.js'
import { unusedFragment } from '../src/validation/validators/unused-fragment.js'
import { memoryStorage } from './_helpers/memory-storage.js'

type Fragments = Record<string, FragmentManifest>

/** A fresh site per scan pass, as `loadSite` gives one, from the current fragments. */
function siteFrom(pages: Record<string, PageManifest>, fragments: Fragments): Site {
  return {
    pages: new Map(Object.entries(pages).map(([name, p]) => [name, { ...p, dir: `pages/${name}` }])),
    fragments: new Map(Object.entries(fragments).map(([name, f]) => [name, { ...f, dir: `fragments/${name}` }])),
    pageLocales: new Map(),
    fragmentLocales: new Map(),
    manifest: { name: 'test-site', targets: { local: {} } } as Site['manifest'],
    templatesDir: undefined,
  } as Site
}

/** Reports the title of the `header` fragment the page shows. */
const headerTitle: Validator = {
  source: 'gazetta',
  name: 'header-title',
  stages: ['background'] as const,
  defaultSeverity: () => 'info',
  async validate({ scope, site }) {
    if (scope.kind !== 'background' || scope.item.kind !== 'page') return []
    const title = site.fragments.get('header')?.content?.title
    return [{ validator: 'header-title', severity: 'info', message: String(title), itemPath: scope.item.itemPath }]
  },
}

function setup(pages: Record<string, PageManifest>, validators: Validator[]) {
  let fragments: Fragments = {
    header: { template: 'header', content: { title: 'Welcome' } },
    layout: { template: 'layout', components: ['@header'] },
  }
  const storage = memoryStorage()
  const scanner = createValidationScanner({
    storage,
    contentRoot: createContentRoot(storage),
    registry: createValidatorRegistry(validators),
    cache: createMemoryCache(),
    loadSiteImpl: async () => siteFrom(pages, fragments),
  })
  return {
    scanner,
    setFragments(next: Fragments) {
      fragments = next
    },
    fragments: () => fragments,
  }
}

const pages: Record<string, PageManifest> = {
  home: { template: 'page', components: ['@header'] },
  about: { template: 'page', components: ['@layout'] },
  plain: { template: 'page', components: [] },
}

describe('rescan after a fragment change', () => {
  it('deleting a fragment gives the pages that use it the missing-fragment error, and restoring it clears it', async () => {
    const t = setup(pages, [referencedFragmentExists])
    await t.scanner.scanAll()
    expect(t.scanner.allIssues()).toEqual([])

    const { header: _deleted, ...rest } = t.fragments()
    t.setFragments(rest)
    await t.scanner.rescan({ kind: 'full' })

    expect(t.scanner.issuesFor('pages/home/page.json').map(i => i.subject)).toEqual(['header'])
    // `layout` uses @header, so layout's own check reports it; `about` uses layout.
    expect(t.scanner.issuesFor('fragments/layout/fragment.json').map(i => i.subject)).toEqual(['header'])
    expect(t.scanner.issuesFor('pages/plain/page.json')).toEqual([])

    t.setFragments({ ...rest, header: { template: 'header', content: { title: 'Welcome' } } })
    await t.scanner.rescan({ kind: 'full' })
    expect(t.scanner.allIssues()).toEqual([])
  })

  it('editing a fragment re-checks the pages that use it, directly or through another fragment', async () => {
    const t = setup(pages, [headerTitle])
    await t.scanner.scanAll()
    expect(t.scanner.issuesFor('pages/home/page.json').map(i => i.message)).toEqual(['Welcome'])

    t.setFragments({ ...t.fragments(), header: { template: 'header', content: { title: 'Hello' } } })
    // A full rescan reaches every item; the page's own manifest is unchanged, so
    // only a cache key that covers its fragments makes it re-run.
    await t.scanner.rescan({ kind: 'full' })

    expect(t.scanner.issuesFor('pages/home/page.json').map(i => i.message)).toEqual(['Hello'])
    expect(t.scanner.issuesFor('pages/about/page.json').map(i => i.message)).toEqual(['Hello'])
  })

  it('re-checks when the loader hands back the same site object with a changed fragment', async () => {
    const site = siteFrom(pages, {
      header: { template: 'header', content: { title: 'Welcome' } },
      layout: { template: 'layout', components: ['@header'] },
    })
    const storage = memoryStorage()
    const scanner = createValidationScanner({
      storage,
      contentRoot: createContentRoot(storage),
      registry: createValidatorRegistry([headerTitle]),
      cache: createMemoryCache(),
      loadSiteImpl: async () => site,
    })
    await scanner.scanAll()
    expect(scanner.issuesFor('pages/home/page.json').map(i => i.message)).toEqual(['Welcome'])

    site.fragments.set('header', { template: 'header', content: { title: 'Hello' }, dir: 'fragments/header' })
    await scanner.rescan({ kind: 'full' })

    expect(scanner.issuesFor('pages/home/page.json').map(i => i.message)).toEqual(['Hello'])
  })

  it('re-checks a translated page when the default-language fragment changes', async () => {
    let header: FragmentManifest = { template: 'header', content: { title: 'Welcome' } }
    const homeFr: PageManifest = { template: 'page', components: ['@header'] }
    const load = (): Site => {
      const site = siteFrom({ home: pages.home }, { header })
      site.manifest = { ...site.manifest, locales: { default: 'en', supported: ['en', 'fr'] } } as Site['manifest']
      site.pageLocales.set('home', {
        default: { ...pages.home, dir: 'pages/home' },
        locales: new Map([['fr', { ...homeFr, dir: 'pages/home' }]]),
      })
      // `header` has a French version, so the French page renders it; reference
      // validators still read the default manifest.
      site.fragmentLocales.set('header', {
        default: { ...header, dir: 'fragments/header' },
        locales: new Map([['fr', { template: 'header', content: { title: 'Bienvenue' }, dir: 'fragments/header' }]]),
      })
      return site
    }
    const storage = memoryStorage()
    const scanner = createValidationScanner({
      storage,
      contentRoot: createContentRoot(storage),
      registry: createValidatorRegistry([headerTitle]),
      cache: createMemoryCache(),
      loadSiteImpl: async () => load(),
    })
    await scanner.scanAll()
    expect(scanner.issuesFor('pages/home/page.fr.json').map(i => i.message)).toEqual(['Welcome'])

    header = { template: 'header', content: { title: 'Hello' } }
    await scanner.rescan({ kind: 'full' })

    expect(scanner.issuesFor('pages/home/page.fr.json').map(i => i.message)).toEqual(['Hello'])
  })
})

describe('unused-fragment follows references elsewhere in the site', () => {
  const layoutIssues = (t: ReturnType<typeof setup>) =>
    t.scanner.issuesFor('fragments/layout/fragment.json').map(i => i.validator)

  it('after a full rescan', async () => {
    const site: Record<string, PageManifest> = { ...pages }
    const t = setup(site, [unusedFragment])
    await t.scanner.scanAll()
    expect(layoutIssues(t)).toEqual([])

    site.about = { template: 'page', components: [] }
    await t.scanner.rescan({ kind: 'full' })
    expect(layoutIssues(t)).toEqual(['unused-fragment'])

    site.about = pages.about
    await t.scanner.rescan({ kind: 'full' })
    expect(layoutIssues(t)).toEqual([])
  })

  it('after saving the page that held the only reference', async () => {
    const site: Record<string, PageManifest> = { ...pages }
    const t = setup(site, [unusedFragment])
    await t.scanner.scanAll()
    const save = () =>
      t.scanner.rescan({
        kind: 'manifest',
        item: { kind: 'page', name: 'about', itemPath: 'pages/about/page.json' },
      })

    site.about = { template: 'page', components: [] }
    await save()
    expect(layoutIssues(t)).toEqual(['unused-fragment'])

    site.about = pages.about
    await save()
    expect(layoutIssues(t)).toEqual([])
  })
})
