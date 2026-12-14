import { createHash } from 'node:crypto'
import { canEncodeRefName } from './item-name.js'
import { collectAssetRefs } from './assets/scan-manifest-for-asset.js'
import type { ComponentEntry, FragmentManifest, PageManifest } from './types.js'

const SIDECAR_RE = /^\.([0-9a-f]{8})\.hash(?:\.([a-z]{2}(?:-[a-z]+)?))?$/
const PUB_SIDECAR_RE = /^\.pub-(\d{8}T\d{6}Z)(-noindex)?(?:\.([a-z]{2}(?:-[a-z]+)?))?$/

/** Build a hash sidecar filename, optionally locale-suffixed. */
export function sidecarNameFor(hash: string, locale?: string): string {
  return locale ? `.${hash}.hash.${locale}` : `.${hash}.hash`
}

/** Parse a hash sidecar filename. Returns { hash, locale? } or null. */
export function parseSidecarName(entryName: string): string | null {
  const m = SIDECAR_RE.exec(entryName)
  return m ? m[1] : null
}

/** Parse locale from a hash sidecar filename. */
export function parseSidecarLocale(entryName: string): string | undefined {
  const m = SIDECAR_RE.exec(entryName)
  return m?.[2] ?? undefined
}

/**
 * Filename-safe encoding for fragment/template names. Fragments can be
 * subfolder-qualified (e.g. "buttons/primary"); we replace `/` with `.`
 * so the name works as a filename component and stays readable in
 * listings.
 *
 * Why `.`: per operations.md, refs are lowercase-kebab-case — `.` is
 * explicitly avoided in ref names ("confuses URL routing"), so using
 * it as the path separator in encoded form is collision-free with
 * the legal input alphabet (letters, digits, `-`, `_`, `/`).
 *
 * The prior `/` ↔ `__` scheme was ambiguous for any input containing
 * `_` (a legitimate character in names like `my_fragment`) — a lone
 * `_` adjacent to `/` encoded to `___` and decoded ambiguously.
 *
 * We reject `.` in inputs at encode time. It's already documented as
 * off-limits in ref names; enforcing it here turns a silent
 * round-trip bug into a loud error for anyone who tries.
 */
export function encodeRefName(name: string): string {
  if (!canEncodeRefName(name)) {
    throw new Error(
      `Invalid reference name "${name}": dot is reserved for path encoding. ` +
        `Use lowercase-kebab-case with / for subfolders (e.g. "buttons/primary").`,
    )
  }
  return name.replace(/\//g, '.')
}
export function decodeRefName(name: string): string {
  return name.replace(/\./g, '/')
}

/** Compact ISO timestamp for `.pub-` sidecar filenames: `20260417T220000Z`. */
export function compactTimestamp(date: Date = new Date()): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

/** Parse compact timestamp back to ISO string: `2026-04-17T22:00:00Z`. */
export function parseCompactTimestamp(compact: string): string {
  // 20260417T220000Z → 2026-04-17T22:00:00Z
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}T${compact.slice(9, 11)}:${compact.slice(11, 13)}:${compact.slice(13, 15)}Z`
}

export interface PubSidecar {
  lastPublished: string // ISO timestamp
  noindex: boolean
}

/** `.pub-20260417T220000Z`, `.pub-20260417T220000Z-noindex`, or `.pub-20260417T220000Z.fr` */
export function pubSidecarNameFor(date: Date = new Date(), noindex = false, locale?: string): string {
  const base = `.pub-${compactTimestamp(date)}${noindex ? '-noindex' : ''}`
  return locale ? `${base}.${locale}` : base
}

export function parsePubSidecarName(entryName: string): PubSidecar | null {
  const m = PUB_SIDECAR_RE.exec(entryName)
  if (!m) return null
  return {
    lastPublished: parseCompactTimestamp(m[1]),
    noindex: !!m[2],
  }
}

/** Parse locale from a pub sidecar filename. */
export function parsePubSidecarLocale(entryName: string): string | undefined {
  const m = PUB_SIDECAR_RE.exec(entryName)
  return m?.[3] ?? undefined
}

/**
 * Walk the component tree and substitute template/fragment refs with their
 * hashed forms (`"name#hash"`) using the provided maps. Returns a new
 * normalized structure — input is not mutated.
 *
 * `fragmentHashes` (from `composeFragmentHashes`) covers every fragment the
 * item bakes into its output: all of them for static pages and for fragments;
 * for ESI pages, all but their own top-level references, which the worker
 * composes per request (`skipFragmentsAtThisLevel`).
 */
function substituteHashes(
  components: ComponentEntry[] | undefined,
  templateHashes: Map<string, string>,
  fragmentHashes?: Map<string, string>,
  skipFragmentsAtThisLevel = false,
): ComponentEntry[] | undefined {
  if (!components) return undefined
  return components.map(entry => {
    if (typeof entry === 'string') {
      if (!fragmentHashes || skipFragmentsAtThisLevel || !entry.startsWith('@')) return entry
      const name = entry.slice(1)
      const h = fragmentHashes.get(name)
      return h ? `@${name}#${h}` : entry
    }
    const hash = templateHashes.get(entry.template)
    return {
      name: entry.name,
      template: hash ? `${entry.template}#${hash}` : entry.template,
      content: entry.content,
      components: substituteHashes(entry.components, templateHashes, fragmentHashes),
    }
  })
}

/**
 * Version of publish output, part of every page and fragment hash. Raise it
 * whenever what publish writes for unchanged content changes, so the next
 * publish rewrites every item instead of skipping them as unchanged
 * (`sidecars.md`, "Hash input").
 *
 * 1: the published-version marker (design-live-check.md Q4).
 * 2: Markdown and rich-text fields sanitized (design-content-trust.md Q2, Q3).
 */
export const RENDER_FORMAT_VERSION = 2

export interface HashManifestOptions {
  templateHashes: Map<string, string>
  /**
   * Hashes of the fragments this item bakes into its output, from
   * `composeFragmentHashes`. Omit to hash the manifest alone.
   */
  fragmentHashes?: Map<string, string>
  /**
   * The item's own top-level `@fragment` references aren't baked in: an
   * ESI page emits placeholders for them and the worker composes them per
   * request. References nested inside its inline components are still baked.
   */
  topLevelFragmentsComposedAtRequest?: boolean
  /**
   * Hashes of the assets the item uses, from `siteAssetHashes` (#1334). The
   * item's own references count (its content and inline components); a baked
   * fragment's count through that fragment's hash. Omit to leave assets out.
   */
  assetHashes?: Map<string, string>
  /** Defaults to `RENDER_FORMAT_VERSION`; tests override it. */
  renderFormatVersion?: number
}

/**
 * Compute the content hash for a page or fragment manifest.
 *
 * Substitutes template references with `name#hash` form in memory (source files
 * are not modified), serializes with stable key ordering, then MD5s. A page's
 * metadata counts too, since it renders into the page's `<head>`, and so do its
 * cache settings, which set an ESI page's cache comment.
 *
 * Result: 8 hex chars.
 */
export function hashManifest(manifest: PageManifest | FragmentManifest, opts: HashManifestOptions): string {
  // Archived manifests may omit `template` (per design-redirect-ui.md
  // Q2 — schema refinement makes template conditionally optional when
  // `archived: true`). The hash still serializes deterministically:
  // missing template normalizes to null, same as content/components do.
  const template = manifest.template
  const rootHash = template !== undefined ? opts.templateHashes.get(template) : undefined
  const normalized: Record<string, unknown> = {
    renderFormat: opts.renderFormatVersion ?? RENDER_FORMAT_VERSION,
    template: template !== undefined ? (rootHash ? `${template}#${rootHash}` : template) : null,
    content: manifest.content ?? null,
    components:
      substituteHashes(
        manifest.components,
        opts.templateHashes,
        opts.fragmentHashes,
        opts.topLevelFragmentsComposedAtRequest,
      ) ?? null,
  }
  // Metadata only when it has a field: `{}` renders the same as no metadata.
  // An archived item publishes as a marker naming its alias target, so a
  // retargeted alias is a change.
  if (manifest.archived) {
    normalized.archived = true
    normalized.aliasOf = manifest.aliasOf ?? null
  }
  // Only items that use an asset carry the field, so their hashes alone change.
  if (opts.assetHashes) {
    const refs = [...collectAssetRefs(manifest)].sort()
    if (refs.length > 0) normalized.assets = refs.map(name => [name, opts.assetHashes!.get(name) ?? null])
  }
  const metadata = 'metadata' in manifest ? manifest.metadata : undefined
  if (metadata && Object.keys(metadata).length > 0) normalized.metadata = metadata
  // A page's cache settings write the ESI cache comment.
  const cache = 'cache' in manifest ? manifest.cache : undefined
  if (cache && Object.keys(cache).length > 0) normalized.cache = cache
  const json = JSON.stringify(normalized, sortedReplacer)
  return createHash('md5').update(json).digest('hex').slice(0, 8)
}

function sortedReplacer(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = (value as Record<string, unknown>)[k]
    }
    return out
  }
  return value
}

/**
 * Hash every fragment together with the fragments it bakes in, at any depth
 * (#1090). A fragment's rendered output contains its nested fragments, so a
 * change to `@logo` must change the hash of `@header` that contains it, and
 * of every page that bakes either. `lookup` must resolve a reference the way
 * rendering does (locale variant, archive alias); `fragmentHashLookup` in
 * `fragment-hashes.ts` builds it from a site. Computed bottom-up with
 * memoisation. A reference cycle is rejected by validation (`circular-fragment`)
 * and can't render; here it is hashed without the back edge instead of looping.
 */
export function composeFragmentHashes(
  names: Iterable<string>,
  lookup: (name: string) => FragmentManifest | null | undefined,
  templateHashes: Map<string, string>,
  assetHashes?: Map<string, string>,
): Map<string, string> {
  const composed = new Map<string, string>()
  const visiting = new Set<string>()
  const visit = (name: string): void => {
    if (composed.has(name) || visiting.has(name)) return
    const frag = lookup(name)
    if (!frag) return
    visiting.add(name)
    for (const ref of fragmentRefs(frag.components)) visit(ref)
    visiting.delete(name)
    composed.set(name, hashManifest(frag, { templateHashes, fragmentHashes: composed, assetHashes }))
  }
  for (const name of names) visit(name)
  return composed
}

function fragmentRefs(components: ComponentEntry[] | undefined): string[] {
  if (!components) return []
  const out: string[] = []
  for (const entry of components) {
    if (typeof entry === 'string') {
      if (entry.startsWith('@')) out.push(entry.slice(1))
    } else {
      out.push(...fragmentRefs(entry.components))
    }
  }
  return out
}
