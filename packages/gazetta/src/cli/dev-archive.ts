/**
 * What `gazetta dev` answers at an archived page's route: a 301 to the
 * alias, or 410 Gone without one, as the served site does
 * (design-soft-delete.md Q10).
 *
 * Goes through the published marker and the response the server builds from
 * it, so an alias resolves to the same route in dev as after a publish.
 */
import { isArchived } from '../archive-helpers.js'
import { defaultLocaleFor, resolveSiteLocales } from '../locale.js'
import { renderArchiveMarker } from '../publish-renderers.js'
import { archiveResponse } from '../runtime/archive-response.js'
import type { Site } from '../site-loader.js'

/**
 * Null when the page is live. `routeParams` are the request's dynamic
 * segments, decoded. Archiving is per page, so the default manifest
 * decides for every language.
 */
export function devArchiveResponse(
  site: Site,
  pageName: string,
  locale?: string,
  routeParams: Record<string, string> = {},
): Response | null {
  const page = site.pages.get(pageName)
  if (!page || !isArchived(page)) return null
  const params = Object.fromEntries(Object.entries(routeParams).map(([k, v]) => [k, encodeURIComponent(v)]))
  // No `defaultPrefix`: dev serves the default language without a prefix, whatever the site sets.
  const response = archiveResponse(renderArchiveMarker(page).indexHtml, {
    locale,
    defaultLocale: resolveSiteLocales(site.manifest)?.default ?? defaultLocaleFor(site.manifest),
    params,
  })
  // A cached 301 would outlive a restore or an alias edit.
  response?.headers.set('Cache-Control', 'no-store')
  return response
}
