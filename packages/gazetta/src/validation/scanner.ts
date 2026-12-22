/**
 * Background validation scanner — runs all background-stage validators across
 * the site and exposes the resulting issues to the admin API + admin UI.
 *
 * Per design-validation.md "Background scanner (Cut 2)" + the implementation
 * plan in design-validation-implementation.md:
 *
 * - Initial full-site scan on admin boot.
 * - Incremental rescan after save: affected item + transitive dependents
 *   (fragment edits invalidate pages via `findDependentsFromSidecars`; asset
 *   and template edits trigger a full-site rescan, pages and fragments in
 *   every language, since no `template-deps` reverse-dep relation exists yet).
 * - When a rescan sees a page route added, removed or changed, every page is
 *   re-checked by the validators that read routes (`readsRoutes`, such as
 *   broken-links); their cache entry includes a fingerprint of the routes, so
 *   the other validators' entries still hit.
 * - When a rescan sees a fragment gain its first reference or lose its last
 *   one, that fragment is re-checked, so its `unused-fragment` hint follows;
 *   its cache entry includes whether it is referenced.
 * - Per-item validation cache keyed by content hash and the hashes of the
 *   assets and fragments the item uses (via `AdminCache`), so an asset or
 *   fragment edit, delete or restore invalidates the items that use it.
 *   Same content = same issues; cache hit short-circuits the validators.
 * - Result store keyed by item path; reads return current issues.
 * - SSE subscribers fired when a scan pass completes (admin UI dot updates).
 *
 * # Multi-instance discipline
 *
 * The scanner is per-instance scope. Each admin instance maintains its own
 * result store + cache; SSE invalidation isn't broadcast across instances.
 * Acceptable because: (a) each instance scans independently from the same
 * source-of-truth storage; (b) save-side invalidation is per-instance via
 * the same code path that wrote the manifest; (c) external changes (git
 * pull) flow through `gazetta dev`'s file watcher per-instance.
 *
 * # SOLID lenses
 *
 * - SRP: scanner orchestrates passes. It doesn't implement validators
 *   (that's per-validator) and doesn't render UI (that's the admin UI).
 * - DIP: depends on `AdminCache` interface, not `MemoryCache`; depends on
 *   the validator registry contract, not specific validators.
 * - OCP: adding a new background-stage validator means registering it in
 *   `defaultValidatorRegistry()`; the scanner picks it up automatically
 *   via `registry.forStage('background')`.
 */
import { createHash } from 'node:crypto'
import { computeAssetHashes, fragmentAssetRefs } from '../asset-hashes.js'
import { collectAssetRefs } from '../assets/scan-manifest-for-asset.js'
import type { AdminCache } from '../cache/types.js'
import type { ContentRoot } from '../content-root.js'
import { resolveSiteLocales } from '../locale.js'
import { findDependentsFromSidecars } from '../publish.js'
import { renderPageForAnalysis } from '../render-for-analysis.js'
import { lookupFragmentForLocale } from '../resolver.js'
import type { Site, LoadSiteOptions } from '../site-loader.js'
import { allFragmentEntries, allPageEntries, loadSite } from '../site-loader.js'
import { flattenStaticPageDeps } from '../static-page-deps.js'
import type { FragmentManifest, PageManifest, StorageProvider } from '../types.js'
import type { ValidatorRegistry } from './registry.js'
import type { Issue, RenderedOutputAccess, SavedItem, Validator } from './types.js'
import { collectReferencedFragments } from './validators/unused-fragment.js'

/**
 * Source of an incremental rescan. Drives which dependents the scanner
 * pulls in.
 */
export type RescanCause =
  /** Manifest of a page or fragment was saved/edited. */
  | { kind: 'manifest'; item: SavedItem }
  /** Fragment edited — the scanner walks dependents transitively. */
  | { kind: 'fragment'; name: string }
  /** Asset edited — the scanner walks the asset's referrers. */
  | { kind: 'asset'; name: string }
  /**
   * Template source changed — full-site rescan is the fallback.
   * After the rescan, the scanner populates `affectedItemCount` on the
   * emitted `ScanEvent.cause` (count of items using the template that
   * have any issue after the pass). The TemplateChangedBanner reads
   * this for its "N items affected" message.
   */
  | { kind: 'template'; name: string; affectedItemCount?: number }
  /** Out-of-band change detected by file watcher; full-site rescan. */
  | { kind: 'full' }

/**
 * Event published when a scan pass finishes. SSE consumers receive these.
 *
 * `cause` carries the rescan trigger when known. The initial `scanAll()`
 * pass at boot omits it (full-site scan with no specific trigger). The
 * file watcher's incremental rescans pass through their `RescanCause`
 * so consumers can react differently per kind — e.g., the
 * template-developer banner (Cut 6) only surfaces when
 * `cause.kind === 'template'`.
 */
export interface ScanEvent {
  /** Wall-clock duration of the scan, ms. */
  durationMs: number
  /** Number of items the scan touched. 0 means cache-hit-only or no items. */
  scanned: number
  /** Total number of issues across the site after this scan. */
  totalIssues: number
  /** Trigger that caused the rescan, when known. Omitted for boot scans. */
  cause?: RescanCause
}

type ScanSubscriber = (event: ScanEvent) => void

export interface ValidationScanner {
  /** Run a full-site scan; updates store + cache. Idempotent. */
  scanAll(): Promise<void>
  /** Incremental rescan triggered by `cause`. */
  rescan(cause: RescanCause): Promise<void>
  /** All current issues. */
  allIssues(): readonly Issue[]
  /** Current issues for one item; empty if clean. */
  issuesFor(itemPath: string): readonly Issue[]
  /** Subscribe to scan-completed events. Returns disposer. */
  subscribe(handler: ScanSubscriber): () => void
}

export interface CreateScannerOptions {
  storage: StorageProvider
  contentRoot: ContentRoot
  registry: ValidatorRegistry
  cache: AdminCache
  /** Hook to load the site (extracted so tests can stub). */
  loadSiteImpl?: (opts: LoadSiteOptions) => Promise<Site>
  /** Site loader options used at every refresh. */
  siteOptions: Omit<LoadSiteOptions, 'contentRoot'>
}

/**
 * Construct a scanner. The scanner doesn't kick off `scanAll()` automatically;
 * callers (CLI boot path) call it after constructing.
 */
export function createValidationScanner(opts: CreateScannerOptions): ValidationScanner {
  const { storage, contentRoot, registry, cache, siteOptions } = opts
  const loadSiteFn = opts.loadSiteImpl ?? loadSite

  const issuesByItem = new Map<string, Issue[]>()
  const subscribers = new Set<ScanSubscriber>()

  function setIssues(itemPath: string, issues: readonly Issue[]) {
    if (issues.length === 0) issuesByItem.delete(itemPath)
    else issuesByItem.set(itemPath, [...issues])
  }

  function totalIssues(): number {
    let n = 0
    for (const arr of issuesByItem.values()) n += arr.length
    return n
  }

  function emit(event: ScanEvent) {
    for (const sub of subscribers) {
      try {
        sub(event)
      } catch {
        // Subscriber faults isolated; one bad subscriber doesn't block siblings.
      }
    }
  }

  async function loadFreshSite(): Promise<Site> {
    return loadSiteFn({ contentRoot, ...siteOptions })
  }

  // Routes fingerprint of the site the last scan pass saw; a rescan that
  // sees a different one re-checks every page with route-reading validators.
  let lastRoutes: string | undefined

  // Fragments that default-language pages and fragments referenced in the last
  // scan pass. A rescan re-checks a fragment that gained its first reference or
  // lost its last one.
  let lastReferenced: ReadonlySet<string> | undefined

  // `routes` is the pass's `routesFingerprint(site)`: computed once per pass,
  // since doing it per item makes a pass quadratic in the number of pages.
  async function validateItem(
    site: Site,
    routes: string,
    assets: AssetHashReader,
    fragments: FragmentHashReader,
    item: SavedItem,
    manifest: PageManifest | FragmentManifest,
  ): Promise<Issue[]> {
    const hash =
      hashManifestStable(manifest) + (await assets.fingerprint(item, manifest)) + fragments.fingerprint(item, manifest)
    const validators = registry.forStage('background')
    const routeReaders = validators.filter(v => v.readsRoutes)
    const ownManifest = validators.filter(v => !v.readsRoutes)
    const renderedOutput = makeRenderedOutputAccess(site)
    const issues = [
      ...(await runCached(cacheKey(item, hash), ownManifest, site, item, manifest, renderedOutput)),
      ...(routeReaders.length === 0
        ? []
        : await runCached(
            `${cacheKey(item, hash)}:routes:${routes}`,
            routeReaders,
            site,
            item,
            manifest,
            renderedOutput,
          )),
    ]
    setIssues(item.itemPath, issues)
    return issues
  }

  async function runCached(
    key: string,
    validators: readonly Validator[],
    site: Site,
    item: SavedItem,
    manifest: PageManifest | FragmentManifest,
    renderedOutput: RenderedOutputAccess,
  ): Promise<Issue[]> {
    const cached = await cache.get<Issue[]>(key)
    if (cached !== null) return cached
    const issues: Issue[] = []
    for (const v of validators) {
      try {
        const out = await v.validate({
          stage: 'background',
          site,
          contentRoot,
          storage,
          scope: { kind: 'background', item, manifest },
          renderedOutput,
        })
        issues.push(...out)
      } catch (err) {
        // Validator threw — surface as an info issue so the scan finishes.
        issues.push({
          validator: v.name,
          severity: 'info',
          message: `Validator "${v.name}" failed: ${(err as Error).message}`,
          itemPath: item.itemPath,
        })
      }
    }
    await cache.set(key, issues)
    return issues
  }

  /**
   * Build a `RenderedOutputAccess` adapter for this scan pass. Validators
   * that need rendered HTML (a11y, html-validity) opt in via the
   * `renderedOutput` field of their input. Validators that don't need it
   * (the 5 ref-existence validators, schema-conformance, altRequired) can
   * ignore the field — they don't trigger a render.
   *
   * The render is itself cached via render-for-analysis's own AdminCache
   * key (content + template + dependency hash), separate from the scanner's
   * issues cache. Same content = same HTML across scans.
   *
   * Fragments aren't rendered as full pages; `htmlFor` returns null for
   * fragment items. Validators that consume rendered output guard on null.
   */
  function makeRenderedOutputAccess(site: Site): RenderedOutputAccess {
    return {
      async htmlFor(item: SavedItem) {
        if (item.kind !== 'page') return null
        if (!siteOptions.templatesDir) return null
        const out = await renderPageForAnalysis(item.name, {
          site,
          cache,
          templatesDir: siteOptions.templatesDir,
          locale: item.locale,
        })
        return out?.html ?? null
      },
    }
  }

  // Shared full-site walk — extracted so scanAll(), rescan({template}),
  // and rescan({full}) share the body. Returns the loaded `site` +
  // wall-clock + count so the caller can decide what the ScanEvent
  // carries (e.g., template rescan adds affectedItemCount to the cause
  // before emitting).
  async function fullScanWalk(): Promise<{ site: Site; durationMs: number; scanned: number }> {
    const start = Date.now()
    const site = await loadFreshSite()
    const routes = routesFingerprint(site)
    const pageEntries = allPageEntries(site)
    const fragmentEntries = allFragmentEntries(site)
    // Every asset any item uses, read in one go: a page's fragments are
    // among the fragments listed here.
    const assets = assetHashReader(site, contentRoot)
    const fragments = fragmentHashReader(site)
    await assets.prefetch(
      [...pageEntries.map(e => e.page), ...fragmentEntries.map(e => e.fragment)].flatMap(m => [...collectAssetRefs(m)]),
    )
    let scanned = 0

    const seen = new Set<string>()
    for (const entry of pageEntries) {
      const item = savedItemFor('page', entry.name, entry.page.dir, entry.locale)
      if (seen.has(item.itemPath)) continue
      seen.add(item.itemPath)
      await validateItem(site, routes, assets, fragments, item, entry.page)
      scanned++
    }
    for (const entry of fragmentEntries) {
      const item = savedItemFor('fragment', entry.name, entry.fragment.dir, entry.locale)
      if (seen.has(item.itemPath)) continue
      seen.add(item.itemPath)
      await validateItem(site, routes, assets, fragments, item, entry.fragment)
      scanned++
    }

    // Stale items in the store (deleted since last scan) get pruned.
    for (const path of [...issuesByItem.keys()]) {
      if (!seen.has(path)) issuesByItem.delete(path)
    }
    lastRoutes = routes
    lastReferenced = fragments.referenced

    return { site, durationMs: Date.now() - start, scanned }
  }

  async function scanAll(): Promise<void> {
    const { durationMs, scanned } = await fullScanWalk()
    emit({ durationMs, scanned, totalIssues: totalIssues() })
  }

  async function rescan(cause: RescanCause): Promise<void> {
    if (cause.kind === 'template') {
      // Template rescan = full-site walk. Compute affectedItemCount
      // post-walk so the emitted ScanEvent (and downstream SSE
      // template-changed event) carries the banner's "N items
      // affected" number in one go — no double emit, no client-side
      // re-walk. Affected = items using the template that have any
      // issue post-scan; issuesByItem is up to date by this point.
      const { site, durationMs, scanned } = await fullScanWalk()
      let affectedItemCount: number | undefined
      try {
        const { computeTemplateImpact } = await import('./template-impact.js')
        affectedItemCount = computeTemplateImpact(
          site,
          cause.name,
          path => issuesByItem.get(path) ?? [],
        ).affectedItemCount
      } catch (err) {
        // Best-effort — banner just shows the template name without a
        // count when this fails. The walk's per-item issues already
        // surfaced via the regular store, which feeds dots + drawer.
        console.warn(
          `  Validation scanner: template-impact count failed for "${cause.name}": ${(err as Error).message}`,
        )
      }
      emit({
        durationMs,
        scanned,
        totalIssues: totalIssues(),
        cause: { ...cause, affectedItemCount },
      })
      return
    }
    if (cause.kind === 'full') {
      const { durationMs, scanned } = await fullScanWalk()
      emit({ durationMs, scanned, totalIssues: totalIssues(), cause })
      return
    }
    const start = Date.now()
    const site = await loadFreshSite()
    const routes = routesFingerprint(site)
    let scanned = 0

    const targets = await targetsForCause(cause, site, contentRoot)
    const assets = assetHashReader(site, contentRoot)
    const fragments = fragmentHashReader(site)
    const toCheck = targets.flatMap(target => {
      const manifest = manifestForItem(site, target)
      return manifest ? [{ target, manifest }] : [] // item disappeared between save and rescan
    })
    await assets.prefetch(toCheck.flatMap(({ target, manifest }) => assets.refsOf(target, manifest)))
    const done = new Set<string>()
    for (const { target, manifest } of toCheck) {
      done.add(target.itemPath)
      await validateItem(site, routes, assets, fragments, target, manifest)
      scanned++
    }

    if (routes !== lastRoutes) {
      // A page was added, removed or moved, so links on any page may have
      // changed. Re-check every page; only route-reading validators miss
      // the cache. Fragments are left out: they have no rendered links.
      const live = new Set<string>()
      const pageEntries = allPageEntries(site)
      await assets.prefetch(pageEntries.flatMap(e => [...collectAssetRefs(e.page)]))
      for (const entry of pageEntries) {
        const item = savedItemFor('page', entry.name, entry.page.dir, entry.locale)
        live.add(item.itemPath)
        if (done.has(item.itemPath)) continue
        done.add(item.itemPath)
        await validateItem(site, routes, assets, fragments, item, entry.page)
        scanned++
      }
      for (const path of [...issuesByItem.keys()]) {
        if (isPageManifestPath(path) && !live.has(path)) issuesByItem.delete(path)
      }
      lastRoutes = routes
    }

    if (lastReferenced) {
      for (const name of site.fragments.keys()) {
        if (fragments.referenced.has(name) === lastReferenced.has(name)) continue
        for (const item of languageVersions(site, 'fragment', name)) {
          const manifest = manifestForItem(site, item)
          if (!manifest || done.has(item.itemPath)) continue
          done.add(item.itemPath)
          await validateItem(site, routes, assets, fragments, item, manifest)
          scanned++
        }
      }
      lastReferenced = fragments.referenced
    }

    emit({ durationMs: Date.now() - start, scanned, totalIssues: totalIssues(), cause })
  }

  function allIssues(): readonly Issue[] {
    const out: Issue[] = []
    for (const arr of issuesByItem.values()) out.push(...arr)
    return out
  }

  function issuesFor(itemPath: string): readonly Issue[] {
    return issuesByItem.get(itemPath) ?? []
  }

  function subscribe(handler: ScanSubscriber): () => void {
    subscribers.add(handler)
    return () => subscribers.delete(handler)
  }

  return { scanAll, rescan, allIssues, issuesFor, subscribe }
}

// ---- helpers --------------------------------------------------------------

function itemPathFor(kind: 'page' | 'fragment', dir: string, locale?: string): string {
  const base = kind === 'page' ? 'page' : 'fragment'
  const ext = locale ? `${base}.${locale}.json` : `${base}.json`
  return `${dir}/${ext}`
}

/**
 * The scanned item for one language version. A translation carries its
 * locale, so the validators get its own manifest and rendered HTML rather
 * than the default language's (#1921).
 */
function savedItemFor(kind: 'page' | 'fragment', name: string, dir: string, locale?: string): SavedItem {
  return { kind, name, itemPath: itemPathFor(kind, dir, locale), ...(locale ? { locale } : {}) }
}

/** The default version of a page or fragment and every translation of it. */
function languageVersions(site: Site, kind: 'page' | 'fragment', name: string): SavedItem[] {
  const item = kind === 'page' ? site.pages.get(name) : site.fragments.get(name)
  if (!item) return []
  const out = [savedItemFor(kind, name, item.dir)]
  const variants = (kind === 'page' ? site.pageLocales : site.fragmentLocales).get(name)?.locales
  for (const locale of variants?.keys() ?? []) out.push(savedItemFor(kind, name, item.dir, locale))
  return out
}

/**
 * Stable hash of a manifest for cache keying. Crypto-grade — same content =
 * same hash across processes. Different from the publish-time
 * `hashManifest()` (which folds in template + fragment hashes); the scanner
 * cares only about manifest content for invalidation purposes.
 *
 * Canonicalizes nested objects by recursively sorting keys before
 * serializing. JSON.stringify's replacer-array form only filters top-level
 * keys, which would silently miss nested mutations.
 */
function hashManifestStable(manifest: PageManifest | FragmentManifest): string {
  return createHash('sha256').update(canonicalJson(manifest)).digest('hex').slice(0, 16)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const parts = keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
  return `{${parts.join(',')}}`
}

function cacheKey(item: SavedItem, contentHash: string): string {
  return `validation:${item.kind}:${encodePath(item.itemPath)}:${contentHash}`
}

/** Reads asset manifest hashes for one scan pass; see {@link assetHashReader}. */
interface AssetHashReader {
  /** The assets an item's issues can depend on. */
  refsOf(item: SavedItem, manifest: PageManifest | FragmentManifest): string[]
  /** Read the hashes of `names` not read yet in this pass. */
  prefetch(names: Iterable<string>): Promise<void>
  /** Cache-key suffix from the hashes of the item's assets; empty when it uses none. */
  fingerprint(item: SavedItem, manifest: PageManifest | FragmentManifest): Promise<string>
}

/**
 * Asset hashes for the cache key (#1989), the same hashes publish uses
 * (`asset-hashes.ts`). A page depends on its own assets and every fragment's,
 * since any fragment may render into it; a fragment on its own. Each asset's
 * manifests are read at most once per pass, and a missing asset keys as
 * missing, so creating it invalidates the items that reference it.
 */
function assetHashReader(site: Site, contentRoot: ContentRoot): AssetHashReader {
  const hashes = new Map<string, string | null>()
  let fragmentRefs: Set<string> | undefined
  function refsOf(item: SavedItem, manifest: PageManifest | FragmentManifest): string[] {
    const refs = collectAssetRefs(manifest)
    if (item.kind === 'page') {
      fragmentRefs ??= fragmentAssetRefs(site)
      for (const name of fragmentRefs) refs.add(name)
    }
    return [...refs].sort()
  }
  async function prefetch(names: Iterable<string>): Promise<void> {
    const missing = [...new Set(names)].filter(name => !hashes.has(name))
    if (missing.length === 0) return
    const read = await computeAssetHashes(contentRoot, missing)
    for (const name of missing) hashes.set(name, read.get(name) ?? null)
  }
  async function fingerprint(item: SavedItem, manifest: PageManifest | FragmentManifest): Promise<string> {
    const refs = refsOf(item, manifest)
    if (refs.length === 0) return ''
    await prefetch(refs)
    const parts = refs.map(name => `${name}=${hashes.get(name) ?? '-'}`)
    return `:assets:${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16)}`
  }
  return { refsOf, prefetch, fingerprint }
}

/** Reads fragment manifest hashes for one scan pass; see {@link fragmentHashReader}. */
interface FragmentHashReader {
  /** Every fragment some default-language page or fragment references, as `unused-fragment` counts them. */
  referenced: ReadonlySet<string>
  /**
   * Cache-key suffix from the hashes of the fragments the item uses, and for a
   * fragment whether anything references it; empty for a page that uses none.
   */
  fingerprint(item: SavedItem, manifest: PageManifest | FragmentManifest): string
}

/**
 * Fragment hashes for the cache key (#2041): every fragment an item uses,
 * directly or nested, resolved through archive aliases the way rendering
 * resolves them (`flattenStaticPageDeps`). A language version keys on both
 * the default-language and its own version of each fragment, and on the
 * fragments either walk reaches: rendering reads its own language, while
 * reference validators read the default manifests. A missing fragment keys
 * as missing, so deleting, restoring or editing a fragment invalidates the
 * items that use it. A fragment also keys on whether it is referenced, which
 * `unused-fragment` reports. Built once per scan pass, like {@link assetHashReader},
 * so each fragment is hashed at most once per language per pass.
 */
function fragmentHashReader(site: Site): FragmentHashReader {
  const resolvedLocales = resolveSiteLocales(site.manifest) ?? undefined
  const referenced = collectReferencedFragments(site)
  const byLocale = new Map<string, Map<string, string>>()
  function hashOf(name: string, locale: string | undefined): string {
    let byName = byLocale.get(locale ?? '')
    if (!byName) {
      byName = new Map()
      byLocale.set(locale ?? '', byName)
    }
    let hash = byName.get(name)
    if (hash === undefined) {
      const fragment = lookupFragmentForLocale(name, { site, locale, resolvedLocales })
      hash = fragment ? hashManifestStable(fragment) : '-'
      byName.set(name, hash)
    }
    return hash
  }
  function fingerprint(item: SavedItem, manifest: PageManifest | FragmentManifest): string {
    const locale = item.locale
    const names = flattenStaticPageDeps(site, manifest).fragments
    if (locale) {
      for (const name of flattenStaticPageDeps(site, manifest, { locale, resolvedLocales }).fragments) names.add(name)
    }
    const usage = item.kind === 'fragment' ? (referenced.has(item.name) ? ':used' : ':unused') : ''
    if (names.size === 0) return usage
    const parts = [...names]
      .sort()
      .map(name => `${name}=${hashOf(name, undefined)}${locale ? `/${hashOf(name, locale)}` : ''}`)
    return `${usage}:fragments:${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16)}`
  }
  return { referenced, fingerprint }
}

/**
 * Fingerprint of every page route, language versions included. Changes when a
 * page is created, deleted, renamed or given another route.
 */
function routesFingerprint(site: Site): string {
  const routes: string[] = []
  for (const page of site.pages.values()) if (page.route) routes.push(page.route)
  for (const entry of site.pageLocales.values()) {
    for (const variant of entry.locales.values()) if (variant.route) routes.push(variant.route)
  }
  return createHash('sha256').update(routes.sort().join('\n')).digest('hex').slice(0, 16)
}

/** A page's manifest path, wherever the content root puts `pages/`. */
function isPageManifestPath(path: string): boolean {
  return /(?:^|\/)page(?:\.[^/]+)?\.json$/.test(path)
}

function encodePath(path: string): string {
  return path.replace(/[/]/g, '.').replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function targetsForCause(
  cause: Exclude<RescanCause, { kind: 'template' } | { kind: 'full' }>,
  site: Site,
  contentRoot: ContentRoot,
): Promise<readonly SavedItem[]> {
  if (cause.kind === 'manifest') return [cause.item]

  if (cause.kind === 'fragment') {
    // Affected: the fragment itself + every page/fragment that references it,
    // in every language: a fragment save may be a translation, and each
    // language version of a dependent renders with its own fragment version.
    const out: SavedItem[] = languageVersions(site, 'fragment', cause.name)
    const dependents = await findDependentsFromSidecars(contentRoot, { fragment: cause.name })
    for (const pageName of dependents.pages) out.push(...languageVersions(site, 'page', pageName))
    for (const fragName of dependents.fragments) out.push(...languageVersions(site, 'fragment', fragName))
    return out
  }

  if (cause.kind === 'asset') {
    // readRefsForAsset would re-introduce a coupling we don't want here;
    // for v1, treat asset edits as full-site rescan: every page and every
    // fragment, in every language, since fragments use assets too (#1989).
    // The cost is low at envelope (5K pages x ~10ms validate per item = 50s
    // worst case; typical scans are <1s thanks to cache hits).
    const out: SavedItem[] = []
    for (const entry of allPageEntries(site)) {
      out.push(savedItemFor('page', entry.name, entry.page.dir, entry.locale))
    }
    for (const entry of allFragmentEntries(site)) {
      out.push(savedItemFor('fragment', entry.name, entry.fragment.dir, entry.locale))
    }
    return out
  }

  // Unreachable per type guards above.
  return []
}

/** The manifest an item names: a translation's own file when it carries a locale. */
function manifestForItem(site: Site, item: SavedItem): PageManifest | FragmentManifest | null {
  if (item.locale) {
    const variants = item.kind === 'page' ? site.pageLocales : site.fragmentLocales
    return variants.get(item.name)?.locales.get(item.locale) ?? null
  }
  if (item.kind === 'page') return site.pages.get(item.name) ?? null
  return site.fragments.get(item.name) ?? null
}
