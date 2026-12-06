/**
 * Gazetta Node production server — serves pages from any StorageProvider
 * with ESI fragment assembly. Same role as the Cloudflare Worker, but
 * runs on Node/Bun for self-hosted deployments (VPS, Docker, Fly.io).
 *
 * SOLID breakdown:
 * - extractLocale: strips locale prefix from URL (SRP)
 * - fetchFragmentEntries: reads fragment files with locale fallback + alias handling (SRP)
 * - findPage: resolves a request path to page HTML (SRP)
 * - acceptLanguageRedirect: middleware for language detection (SRP, OCP)
 * - createServer: composes the above into a Hono app
 */

import { Hono, type Context } from 'hono'
import { logger } from 'hono/logger'
import { createHash } from 'node:crypto'
import type { SiteManifest, StorageProvider, TargetConfig, TargetType } from './types.js'
import { assembleEsi, parseCacheComment } from './assemble.js'
import { isPublicSitePath } from './public-site-path.js'
import { assetServeRoutes } from './assets/serve-route.js'
import type { TransformAdapter } from './transforms/adapter.js'
import { defaultSharpAdapter } from './transforms/sharp.js'
import { assetMimeForPath, exactArrayBuffer, ifNoneMatches } from './assets/serve-shared.js'
import { archiveGoneResponse, archiveResponse } from './runtime/archive-response.js'
import { aliasTargetIssue, parseArchiveMarker } from './runtime/archive-marker.js'
import { deriveRoute, fillRouteParams } from './runtime/derive-route.js'
import { localeRoutePrefix } from './locale.js'
import { resolveTargetLanguages } from './target-locales.js'
import { routeRequest, type LocaleRouting } from './runtime/locale-route.js'
import { fetchFragmentEntries } from './runtime/fragment-fetch.js'

/** Locale options for `createServer`: the target's languages, default and
 * prefix rule (inherited from the site), plus the site's default language,
 * which names the `index.html` files (#1146). Empty object when the site
 * has no `locales` config. */
export function serveLocaleOptions(
  site: SiteManifest,
  target?: TargetConfig,
): Pick<ServeOptions, 'locales' | 'defaultLocale' | 'defaultPrefix' | 'detection' | 'contentLocale'> {
  const languages = resolveTargetLanguages(site, target)
  if (!languages) return {}
  const loc = languages.target
  return {
    locales: loc.supported,
    defaultLocale: loc.default,
    defaultPrefix: loc.defaultPrefix,
    detection: loc.detection,
    contentLocale: languages.contentDefault,
  }
}

export interface ServeOptions {
  storage: StorageProvider
  /** Target type: 'dynamic' assembles fragments at request time (ESI), 'static' serves pre-rendered HTML directly */
  type?: TargetType
  /** Supported locale codes (lowercase). When set, enables locale-prefix routing (e.g. /fr/about → pages/about/index.fr.html). */
  locales?: string[]
  /** Default locale — requests to the default locale have no URL prefix. Falls back to first in `locales`. */
  defaultLocale?: string
  /** When true, the default locale also gets a URL prefix (e.g. /en/about). */
  defaultPrefix?: boolean
  /** When true, redirects unlocalized requests to the best Accept-Language match (302). */
  detection?: boolean
  /** The site's default language: its pages are `index.html`, other languages `index.<locale>.html`. Defaults to `defaultLocale`. */
  contentLocale?: string
  /** The target's transform adapter; its cache policy applies to `/assets/*`. Sharp when unset. */
  transforms?: TransformAdapter
}

// ---------------------------------------------------------------------------
// Locale resolution (SRP)
// ---------------------------------------------------------------------------

export interface LocaleRoute {
  /** The locale extracted from the URL prefix, or undefined for default locale requests. */
  locale: string | undefined
  /** The request path with locale prefix stripped. */
  path: string
}

/**
 * Extract a locale prefix from a request path. Returns the locale (if any)
 * and the remaining path. Only matches against the provided supported set.
 */
export function extractLocale(requestPath: string, locales: string[]): LocaleRoute {
  if (locales.length === 0) return { locale: undefined, path: requestPath }
  const parts = requestPath.split('/').filter(Boolean)
  if (parts.length > 0 && locales.includes(parts[0])) {
    return { locale: parts[0], path: '/' + parts.slice(1).join('/') || '/' }
  }
  return { locale: undefined, path: requestPath }
}

// ---------------------------------------------------------------------------
// Accept-Language detection (SRP, OCP — pluggable middleware)
// ---------------------------------------------------------------------------

/**
 * Parse the Accept-Language header and return the best matching locale
 * from the supported set. Returns undefined if no match.
 */
export function matchAcceptLanguage(header: string | undefined, locales: string[]): string | undefined {
  if (!header || locales.length === 0) return undefined
  // Parse Accept-Language: fr-FR,fr;q=0.9,en;q=0.8 → sorted by quality
  const entries = header.split(',').map(part => {
    const [lang, ...params] = part.trim().split(';')
    const q = params.find(p => p.trim().startsWith('q='))
    return { lang: lang.trim().toLowerCase(), q: q ? parseFloat(q.trim().slice(2)) : 1 }
  })
  entries.sort((a, b) => b.q - a.q)

  for (const { lang } of entries) {
    // Exact match (e.g. fr-fr → fr-fr)
    if (locales.includes(lang)) return lang
    // Language-only match (e.g. fr-fr → fr)
    const base = lang.split('-')[0]
    if (locales.includes(base)) return base
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Fragment fetching with locale fallback (SRP)
// ---------------------------------------------------------------------------

async function readFragmentHtml(storage: StorageProvider, path: string): Promise<string | null> {
  try {
    return await storage.readFile(path.slice(1))
  } catch {
    // Locale fragment not found — fall back to default locale
    // e.g. /fragments/header/index.fr.html → /fragments/header/index.html
    const localeFallback = path.replace(/\/index\.[a-z-]+\.html$/, '/index.html')
    if (localeFallback !== path) {
      try {
        return await storage.readFile(localeFallback.slice(1))
      } catch {
        /* fallback also missing */
      }
    }
    return null
  }
}

// ---------------------------------------------------------------------------
// Page lookup (SRP)
// ---------------------------------------------------------------------------

export interface FindPageResult {
  html: string
  locale: string | undefined
  /** Values captured from the request's dynamic route segments. */
  params?: Record<string, string>
}

/**
 * Resolve a request path to page HTML. Handles locale-suffixed files
 * (index.fr.html) and dynamic route segments ([param]).
 */
export async function findPage(
  storage: StorageProvider,
  requestPath: string,
  locales?: string[],
  routing?: Omit<LocaleRouting, 'locales'>,
): Promise<FindPageResult | null> {
  const {
    locale,
    path: resolvedPath,
    indexFile,
    translated,
  } = routeRequest(requestPath, { ...routing, locales: locales ?? [] })

  // Try exact page path
  const pagePath = resolvedPath === '/' ? `pages/home/${indexFile}` : `pages${resolvedPath}/${indexFile}`
  try {
    return { html: await storage.readFile(pagePath), locale }
  } catch {
    // Translation not found — fall back to the default-language file
    if (translated) {
      const fallback = resolvedPath === '/' ? 'pages/home/index.html' : `pages${resolvedPath}/index.html`
      try {
        return { html: await storage.readFile(fallback), locale }
      } catch {
        /* fallback also missing — continue to dynamic routes */
      }
    }
  }

  // Dynamic segments — list parent dir, find [param] entries
  const parts = resolvedPath.split('/').filter(Boolean)
  for (let i = parts.length - 1; i >= 0; i--) {
    const parentDir = parts.slice(0, i).join('/')
    const prefix = parentDir ? `pages/${parentDir}` : 'pages'
    try {
      const entries = await storage.readDir(prefix)
      for (const entry of entries) {
        if (entry.isDirectory && entry.name.startsWith('[') && entry.name.endsWith(']')) {
          const dynamicParts = [...parts]
          dynamicParts[i] = entry.name
          const params = { [entry.name.slice(1, -1)]: parts[i] }
          const dynamicPath = `pages/${dynamicParts.join('/')}/${indexFile}`
          try {
            return { html: await storage.readFile(dynamicPath), locale, params }
          } catch {
            if (translated) {
              try {
                return { html: await storage.readFile(`pages/${dynamicParts.join('/')}/index.html`), locale, params }
              } catch {
                /* fallback also missing */
              }
            }
          }
        }
      }
    } catch {
      /* dir not found */
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// Server composition
// ---------------------------------------------------------------------------

export function createServer(options: ServeOptions) {
  const { storage, type = 'dynamic', locales, detection } = options
  const defaultPrefix = options.defaultPrefix ?? false
  const defaultLocale = options.defaultLocale ?? locales?.[0]
  // Without a default, any listed language is a prefix (routing before #1146).
  const routing = {
    defaultLocale: options.defaultLocale,
    defaultPrefix,
    contentLocale: options.contentLocale ?? options.defaultLocale,
  }
  const nonDefaultLocales = locales?.filter(l => l !== defaultLocale) ?? []
  const archiveFor = (html: string, locale: string | undefined, params?: Record<string, string>) =>
    archiveResponse(html, { locale, defaultLocale, defaultPrefix, params })

  // Static targets store each language's version at the language's route,
  // so an alias redirect keeps the request's language only when the
  // destination has a version in it; otherwise the 301 goes to the
  // destination's page in the target's default language, like the
  // `_redirects` row (design-soft-delete.md Q10, #1146).
  const staticArchiveFor = async (html: string, requestPath: string) => {
    const { locale } = routeRequest(requestPath, { ...routing, locales: locales ?? [] })
    let effectiveLocale = locale
    if (locale && locale !== defaultLocale && defaultLocale) {
      const marker = parseArchiveMarker(html)
      if (marker?.kind === 'alias' && aliasTargetIssue(marker.target) === null) {
        const route = fillRouteParams(deriveRoute(marker.target))
        if (route === null) return archiveGoneResponse()
        const prefix = localeRoutePrefix(locale, {
          supported: locales ?? [],
          default: defaultLocale,
          defaultPrefix,
          detection: false,
          fallbacks: {},
        })
        const rel = `${prefix.slice(1)}${route === '/' ? '' : route}/index.html`
        let hasVersion = false
        for (const candidate of [`/${rel}`, rel]) {
          if (await storage.exists(candidate)) {
            hasVersion = true
            break
          }
        }
        if (!hasVersion) effectiveLocale = undefined
      }
    }
    return archiveResponse(html, { locale: effectiveLocale, defaultLocale, defaultPrefix })
  }
  const readFragment = (path: string) => readFragmentHtml(storage, path)
  const app = new Hono()

  app.use(logger())

  // Strip trailing slashes — normalize /fr/ to /fr, /about/ to /about.
  // Re-dispatches through Hono router. No redirect — preserves POST body.
  app.use(async (c, next) => {
    const url = new URL(c.req.url)
    if (url.pathname !== '/' && url.pathname.endsWith('/')) {
      url.pathname = url.pathname.slice(0, -1)
      // Copy the fields across instead of passing c.req.raw as the init:
      // @hono/node-server's request isn't a native Request, and Node 26's
      // fetch throws reading its `duplex` getter ("Illegal invocation").
      const raw = c.req.raw
      const init: RequestInit & { duplex?: 'half' } = { method: raw.method, headers: raw.headers, signal: raw.signal }
      if (raw.body) {
        init.body = raw.body
        init.duplex = 'half'
      }
      return app.fetch(new Request(url, init), c.env)
    }
    return next()
  })

  app.get('/health', c => c.json({ ok: true }))

  /**
   * Cache lifetime for a stored non-page file on a static target (#1249):
   * publish fingerprints /assets/ names, so they can be immutable; other
   * files (robots.txt, sitemap.xml, favicon) get the ESI routes' one hour.
   */
  function staticFileCacheControl(requestPath: string): string {
    if (requestPath.startsWith('/assets/')) return 'public, max-age=31536000, immutable'
    return 'public, max-age=3600'
  }

  /**
   * A stored HTML file on a static target: the page URL (`/about`) and the
   * file URL (`/about/index.html`) both answer with an ETag and
   * `max-age=0, must-revalidate`, so a CDN in front revalidates after a
   * publish (#1871). The 304 carries the same Cache-Control as the 200
   * (RFC 9110 §15.4.5) and If-None-Match uses weak comparison (#1877).
   */
  function staticHtmlResponse(c: Context, html: string): Response {
    const etag = `"${createHash('sha256').update(html).digest('hex').slice(0, 16)}"`
    const headers = { 'Cache-Control': 'public, max-age=0, must-revalidate', ETag: etag }
    if (ifNoneMatches(c.req.header('If-None-Match'), etag)) return new Response(null, { status: 304, headers })
    return c.html(html, 200, headers)
  }

  if (type === 'static') {
    app.get('*', async c => {
      const requestPath = new URL(c.req.url).pathname
      // Private storage (audit log, history, manifests, sidecars) answers
      // 404, like a missing page.
      if (!isPublicSitePath(requestPath)) {
        return c.html('<h1>404 — Page not found</h1>', 404)
      }
      const filePath = requestPath === '/' ? 'index.html' : `${requestPath.replace(/\/$/, '')}/index.html`
      try {
        const html = await storage.readFile(filePath)
        const archived = await staticArchiveFor(html, requestPath)
        if (archived) return archived
        return staticHtmlResponse(c, html)
      } catch {
        // Not a page — serve the stored file byte-exact with a content
        // type from its extension (#1249). Reading it as UTF-8 text and
        // answering `c.html` corrupted binary files and typed every
        // stored file as text/html. HTML files keep the text path so
        // the archived-page check still runs.
        const contentType = assetMimeForPath(requestPath)
        const isHtml = requestPath.endsWith('.html') || requestPath.endsWith('.htm')
        if (isHtml) {
          try {
            const html = await storage.readFile(requestPath.slice(1))
            const archived = await staticArchiveFor(html, requestPath)
            if (archived) return archived
            return staticHtmlResponse(c, html)
          } catch {
            // fall through to the 404 chain below
          }
        }
        try {
          const bytes = await storage.readBytes(requestPath.slice(1))
          return new Response(exactArrayBuffer(bytes), {
            headers: {
              'Content-Type': contentType,
              'Cache-Control': staticFileCacheControl(requestPath),
            },
          })
        } catch {
          // The target's own 404.html, as plain hosts show it (#1152).
          try {
            return c.html(await storage.readFile('404.html'), 404)
          } catch {
            return c.html('<h1>404 — Page not found</h1>', 404)
          }
        }
      }
    })
    return app
  }

  // ESI mode — assemble fragments at request time

  // Root-level files (sitemap.xml, robots.txt) — served from storage
  app.get('/sitemap.xml', async c => {
    try {
      const content = await storage.readFile('sitemap.xml')
      return new Response(content, {
        headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      })
    } catch {
      return c.notFound()
    }
  })
  app.get('/robots.txt', async c => {
    try {
      const content = await storage.readFile('robots.txt')
      return new Response(content, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      })
    } catch {
      return c.notFound()
    }
  })

  // Hashed CSS/JS — immutable cache. Private storage under these prefixes
  // (per-item sidecars, manifests) answers 404 before any storage read: one
  // rule shared with every other server (design-public-storage.md Q4).
  app.get('/pages/*', async c => serveAsset(c, storage, true))
  app.get('/fragments/*', async c => serveAsset(c, storage))

  // Published assets (content-addressed uploads) — the same shared route
  // `gazetta dev` mounts, so ESI serve answers the /assets/* URLs that
  // templates emit. Registered before locale detection and the page
  // catch-all, which would otherwise 404 or redirect them (#1330).
  app.route(
    '/',
    assetServeRoutes({
      resolveStorage: async () => storage,
      resolveAdapter: async () => options.transforms ?? defaultSharpAdapter,
    }),
  )

  // Accept-Language detection — redirect unlocalized requests to best match
  if (detection && nonDefaultLocales.length > 0) {
    app.get('*', async (c, next) => {
      const requestPath = new URL(c.req.url).pathname
      // Only redirect paths that don't already have a locale prefix. With
      // defaultPrefix on, the default locale's prefix counts too — otherwise
      // /en/about would look unlocalized and redirect to /fr/en/about.
      const prefixLocales = defaultPrefix ? (locales ?? []) : nonDefaultLocales
      const { locale: existingLocale } = extractLocale(requestPath, prefixLocales)
      if (existingLocale) return next()
      // Check cookie opt-out (user explicitly chose a locale)
      const localeCookie = c.req.header('Cookie')?.match(/(?:^|;\s*)locale=([a-z-]+)/)?.[1]
      if (localeCookie && nonDefaultLocales.includes(localeCookie)) {
        return c.redirect(`/${localeCookie}${requestPath === '/' ? '' : requestPath}`, 302)
      }
      // Match Accept-Language against non-default locales
      const match = matchAcceptLanguage(c.req.header('Accept-Language'), nonDefaultLocales)
      if (match) return c.redirect(`/${match}${requestPath === '/' ? '' : requestPath}`, 302)
      return next()
    })
  }

  // Page serving with ESI assembly
  app.get('*', async c => {
    const requestPath = new URL(c.req.url).pathname

    const result = await findPage(storage, requestPath, locales, routing)
    if (!result) {
      const notFound = await findPage(storage, '/404', locales, routing)
      if (notFound && !archiveResponse(notFound.html)) {
        const { html: raw404 } = parseCacheComment(notFound.html)
        const fragEntries = await fetchFragmentEntries(readFragment, raw404)
        return c.html(assembleEsi(raw404, fragEntries), 404)
      }
      return c.html('<h1>404 — Page not found</h1>', 404)
    }

    const archived = archiveFor(result.html, result.locale, result.params)
    if (archived) return archived

    const { html: rawHtml, browser, edge } = parseCacheComment(result.html)
    const fragEntries = await fetchFragmentEntries(readFragment, rawHtml)
    const html = assembleEsi(rawHtml, fragEntries)

    const etag = `"${createHash('sha256').update(html).digest('hex').slice(0, 16)}"`
    const cacheControl = `public, max-age=${browser}, s-maxage=${edge}`
    // Weak comparison, and the 304 keeps the 200's Cache-Control (#1877).
    if (ifNoneMatches(c.req.header('If-None-Match'), etag)) {
      return new Response(null, { status: 304, headers: { 'Cache-Control': cacheControl, ETag: etag } })
    }

    const headers: Record<string, string> = {
      'Cache-Control': cacheControl,
      ETag: etag,
    }
    // Set locale cookie when visiting a locale-prefixed URL — persists the
    // author's language choice so Accept-Language detection doesn't override it.
    if (result.locale && nonDefaultLocales.length > 0) {
      headers['Set-Cookie'] = `locale=${result.locale}; Path=/; SameSite=Lax; Max-Age=31536000`
    }
    return c.html(html, 200, headers)
  })

  return app
}

async function serveAsset(c: any, storage: StorageProvider, checkArchive = false) {
  const path = new URL(c.req.url).pathname.slice(1)
  if (!isPublicSitePath(path)) return c.notFound()
  try {
    const content = await storage.readFile(path)
    const ext = path.split('.').pop()
    if (checkArchive && ext === 'html') {
      const archived = archiveResponse(content)
      if (archived) return archived
    }
    const contentType = ext === 'css' ? 'text/css' : ext === 'js' ? 'text/javascript' : 'text/html'
    return new Response(content, {
      headers: {
        'Content-Type': `${contentType}; charset=utf-8`,
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    })
  } catch {
    return c.notFound()
  }
}
