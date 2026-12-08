/**
 * Unit tests for the broken-links validator.
 *
 * Pre-rendered HTML strings + a stub Site exercise the link-extraction
 * + route-matching path. External / pseudo-protocol / anchor-only URLs
 * must be skipped; broken internal links surface as warns at background,
 * errors at pre-publish.
 */
import { describe, it, expect } from 'vitest'
import type { PageManifest } from '../src/types.js'
import type { Site } from '../src/site-loader.js'
import type { ContentRoot } from '../src/content-root.js'
import type { RenderedOutputAccess, SavedItem } from '../src/validation/types.js'
import { brokenLinks } from '../src/validation/validators/broken-links.js'

function buildSite(pages: Record<string, string>): Site {
  const pageMap = new Map<string, PageManifest & { dir: string }>()
  for (const [name, route] of Object.entries(pages)) {
    pageMap.set(name, { template: 'x', content: {}, route, dir: `pages/${name}` })
  }
  return {
    pages: pageMap,
    fragments: new Map(),
    pageLocales: new Map(),
    fragmentLocales: new Map(),
    manifest: { name: 't', targets: { local: {} } } as Site['manifest'],
    templatesDir: undefined,
  } as Site
}

const stubRoot = { rootPath: '', join: () => '' } as unknown as ContentRoot
const stubStorage = {} as never

function renderedAs(html: string): RenderedOutputAccess {
  return { htmlFor: async () => html }
}

const item: SavedItem = { kind: 'page', name: 'home', itemPath: 'pages/home/page.json' }

describe('broken-links validator', () => {
  it('produces no issues when all internal links resolve', async () => {
    const site = buildSite({ home: '/', about: '/about', contact: '/contact' })
    const html = `<a href="/about">about</a> <a href="/contact">contact</a> <a href="/">home</a>`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })

  it('flags an internal link that does not match any page route', async () => {
    const site = buildSite({ home: '/', about: '/about' })
    const html = `<a href="/missing-page">broken</a>`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toHaveLength(1)
    expect(issues[0].validator).toBe('broken-links')
    expect(issues[0].severity).toBe('warn')
    expect(issues[0].message).toContain('/missing-page')
  })

  it('skips external links', async () => {
    const site = buildSite({ home: '/' })
    const html = `<a href="https://example.com">ext</a> <a href="http://other.com">also</a>`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })

  it('skips pseudo-protocols and anchors', async () => {
    const site = buildSite({ home: '/' })
    const html = `<a href="mailto:foo@bar.com">m</a> <a href="#section">a</a> <a href="tel:+1234">t</a>`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })

  it('accepts asset paths without checking', async () => {
    const site = buildSite({ home: '/' })
    const html = `<img src="/assets/hero-abc123.jpg"> <link href="/assets/style.css">`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })

  it('accepts dynamic route matches', async () => {
    const site = buildSite({ home: '/', 'blog/[slug]': '/blog/:slug' })
    const html = `<a href="/blog/hello-world">post</a>`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })

  it('strips query + hash before matching', async () => {
    const site = buildSite({ home: '/', about: '/about' })
    const html = `<a href="/about?ref=home#bio">about</a>`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })

  it('emits warn at pre-publish (operator promotes via publishAudit.strict)', async () => {
    // Per design-validation.md "Stage × validator matrix" + the
    // publish-audit's strict-promotion flow: validators stay warn at
    // every stage, and the orchestrator turns warns into errors at
    // the publish gate when the destination target opts into strict.
    const site = buildSite({ home: '/' })
    const html = `<a href="/missing">broken</a>`
    const issues = await brokenLinks.validate({
      stage: 'pre-publish',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'pre-publish', items: [item] },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toHaveLength(1)
    expect(issues[0].severity).toBe('warn')
  })

  it('does not run on save-delta scope', async () => {
    const site = buildSite({ home: '/' })
    const html = `<a href="/missing">broken</a>`
    const issues = await brokenLinks.validate({
      stage: 'save-delta',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: {
        kind: 'save-delta',
        item,
        before: null,
        after: { template: 't', content: {} },
      },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })

  it('returns no issues when renderedOutput is absent', async () => {
    const site = buildSite({ home: '/' })
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
    })
    expect(issues).toEqual([])
  })

  it('names each broken link as written in its subject (#1756)', async () => {
    const site = buildSite({ home: '/' })
    const html = `<a href="/gone?x=1#top">a</a> <img src="/missing.png">`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues.map(i => i.subject)).toEqual(['/gone?x=1#top', '/missing.png'])
  })
})

describe('broken-links route set (#1294)', () => {
  it('reads the site routes once per validate() call, not once per link', async () => {
    const site = buildSite({ home: '/', about: '/about' })
    let pageReads = 0
    let localeReads = 0
    const pages = site.pages
    const pageLocales = site.pageLocales
    site.pages = Object.assign(Object.create(pages), {
      values: () => {
        pageReads++
        return pages.values()
      },
    }) as Site['pages']
    site.pageLocales = Object.assign(Object.create(pageLocales), {
      values: () => {
        localeReads++
        return pageLocales.values()
      },
    }) as Site['pageLocales']
    const html = `<a href="/about">a</a> <a href="/">h</a> <a href="/missing">m</a> <a href="/about?x=1">q</a>`
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues.map(i => i.subject)).toEqual(['/missing'])
    expect(pageReads).toBe(1)
    expect(localeReads).toBe(1)
  })
  it.each([
    ['embedded placeholder', '<img src="/assets/__missing__.svg">', '/assets/__missing__.svg'],
    ['downloadable placeholder', '<a href="/assets/__missing__">file</a>', '/assets/__missing__'],
    ['relative placeholder', '<img src="assets/__missing__.svg">', 'assets/__missing__.svg'],
    ['placeholder with a query', '<img src="/assets/__missing__.svg?w=400">', '/assets/__missing__.svg?w=400'],
  ])('flags the missing-asset placeholder (%s)', async (_label, html, ref) => {
    const site = buildSite({ home: '/' })
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toHaveLength(1)
    expect(issues[0].severity).toBe('warn')
    expect(issues[0].subject).toBe(ref)
    expect(issues[0].message).toBe(`${ref}: asset does not exist`)
  })

  it('accepts a real asset whose name starts with __missing__', async () => {
    const site = buildSite({ home: '/' })
    const html = '<img src="/assets/__missing__-ab12cd34.svg">'
    const issues = await brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
    expect(issues).toEqual([])
  })
})

describe('broken-links: schemes and relative links', () => {
  async function run(site: Site, pageItem: SavedItem, html: string) {
    return brokenLinks.validate({
      stage: 'background',
      site,
      contentRoot: stubRoot,
      storage: stubStorage,
      scope: { kind: 'background', item: pageItem, manifest: { template: 't', content: {} } },
      renderedOutput: renderedAs(html),
    })
  }

  it('skips any link with a URI scheme, such as sms: and geo:', async () => {
    const site = buildSite({ home: '/' })
    const issues = await run(site, item, `<a href="sms:+1234">s</a> <a href="geo:37.78,-122.4">g</a>`)
    expect(issues).toEqual([])
  })

  it('resolves relative links against the page route', async () => {
    const site = buildSite({ home: '/', about: '/about', 'blog/post': '/blog/post' })
    const postItem: SavedItem = { kind: 'page', name: 'blog/post', itemPath: 'pages/blog/post/page.json' }
    const issues = await run(site, postItem, `<a href="../about">a</a> <a href="missing">m</a>`)
    expect(issues).toHaveLength(1)
    expect(issues[0].subject).toBe('missing')
    expect(issues[0].message).toContain('/blog/missing')
  })

  it('treats a relative link into the assets folder as an asset path', async () => {
    const site = buildSite({ home: '/', 'blog/post': '/blog/post' })
    const postItem: SavedItem = { kind: 'page', name: 'blog/post', itemPath: 'pages/blog/post/page.json' }
    expect(await run(site, postItem, `<img src="../assets/hero-ab12cd34.jpg">`)).toEqual([])
  })

  it('ignores whitespace around a link, as browsers do', async () => {
    const site = buildSite({ home: '/', about: '/about' })
    expect(await run(site, item, `<a href=" sms:+1234 ">s</a> <a href=" /about ">a</a>`)).toEqual([])
  })

  it('matches a relative link to a route with non-ASCII characters', async () => {
    const site = buildSite({ home: '/', café: '/café' })
    expect(await run(site, item, `<a href="café">c</a>`)).toEqual([])
  })
})
