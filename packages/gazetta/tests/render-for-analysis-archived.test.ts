/**
 * Archived pages are not rendered for analysis (#1958).
 *
 * An archived page publishes a marker, not a page, so the rendered-output
 * validators (a11y, html-validity) have nothing to check. A redirect is an
 * archived page with no template; rendering one used to throw in
 * `resolvePage` and log a `[validation/render-for-analysis]` warning for
 * every redirect on every background scan.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryCache } from '../src/cache/memory.js'
import { createContentRoot } from '../src/content-root.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { renderPageForAnalysis } from '../src/render-for-analysis.js'
import { loadSite, type Site } from '../src/site-loader.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { createValidationScanner } from '../src/validation/scanner.js'
import { accessibility } from '../src/validation/validators/accessibility.js'
import { htmlValidity } from '../src/validation/validators/html-validity.js'
import type { Validator } from '../src/validation/types.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterManifest, starterTargetDir, starterTemplatesDir } from './_helpers/starter.js'

const storage = createFilesystemProvider()

/** The starter's home page as the only live page, plus a redirect and an archived page. */
async function siteWithArchivedPages(): Promise<Site> {
  const site = await loadSite({
    siteDir: starterTargetDir,
    storage,
    templatesDir: starterTemplatesDir,
    manifest: await starterManifest(),
  })
  const home = site.pages.get('home')!
  const homeFr = site.pageLocales.get('home')!.locales.get('fr')!
  // One live page keeps the scan short.
  site.pages.clear()
  site.pageLocales.clear()
  site.pages.set('home', home)
  // A redirect: archived, aliased, no template.
  site.pages.set('old-home', { archived: true, aliasOf: 'home', route: '/old-home', dir: 'pages/old-home' })
  // An archived page that still has its template and content, and a translation.
  const retired = { ...home, archived: true, route: '/retired', dir: 'pages/retired' }
  site.pages.set('retired', retired)
  site.pageLocales.set('retired', {
    default: retired,
    locales: new Map([['fr', { ...homeFr, route: '/fr/retired', dir: 'pages/retired' }]]),
  })
  return site
}

/** Records the pages the scan rendered, beside the real rendered-output validators. */
function renderRecorder(): { validator: Validator; rendered: string[] } {
  const rendered: string[] = []
  const validator: Validator = {
    source: 'gazetta',
    name: 'render-recorder',
    stages: ['background'] as const,
    defaultSeverity: () => 'info',
    async validate({ scope, renderedOutput }) {
      if (scope.kind === 'background' && (await renderedOutput?.htmlFor(scope.item))) rendered.push(scope.item.name)
      return []
    },
  }
  return { validator, rendered }
}

afterEach(() => vi.restoreAllMocks())

describe('render-for-analysis on archived pages', () => {
  it('background scan of a site with a redirect logs no render errors and reports no issues for it', async () => {
    const site = await siteWithArchivedPages()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recorder = renderRecorder()
    const scanner = createValidationScanner({
      storage: memoryStorage(),
      contentRoot: createContentRoot(memoryStorage()),
      registry: createValidatorRegistry([htmlValidity, accessibility, recorder.validator]),
      cache: createMemoryCache(),
      siteOptions: { templatesDir: starterTemplatesDir, manifest: site.manifest },
      loadSiteImpl: async () => site,
    })

    await scanner.scanAll()

    const renderWarnings = warn.mock.calls.filter(args => String(args[0]).includes('render-for-analysis'))
    expect(renderWarnings).toEqual([])
    expect(scanner.issuesFor('pages/old-home/page.json')).toEqual([])
    expect(scanner.issuesFor('pages/retired/page.json')).toEqual([])
    // Only the live page is rendered and checked.
    expect(recorder.rendered).toEqual(['home'])
  }, 30_000)

  it('returns null for an archived page, with or without a template, in any language', async () => {
    const site = await siteWithArchivedPages()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const opts = { site, cache: createMemoryCache(), templatesDir: starterTemplatesDir }

    expect(await renderPageForAnalysis('old-home', opts)).toBeNull()
    expect(await renderPageForAnalysis('retired', opts)).toBeNull()
    // A translation carries no archive flag; the default-language page decides (the publish audit passes a locale).
    expect(await renderPageForAnalysis('retired', { ...opts, locale: 'fr' })).toBeNull()
    expect(await renderPageForAnalysis('home', opts)).not.toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })
})
