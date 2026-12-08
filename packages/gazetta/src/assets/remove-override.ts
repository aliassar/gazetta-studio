/**
 * Remove a single locale/theme override from an asset.
 *
 * Author-facing semantics (design-media.md → "Remove French bytes
 * override"):
 *   "Always allowed; locale bytes overrides don't own refs independently.
 *    Effect: deletes locale bytes + variants. The locale falls back to
 *    default bytes — no broken refs, no code changes in referring pages."
 *
 * The override manifest keeps its metadata (alt, focal point, title,
 * description) with the byte fields dropped; it's deleted only when no
 * metadata is left (design-media.md M4).
 *
 * Single responsibility: delete the override slice cleanly. Owns:
 *   - resolve the override slice from `enumerateAssetStoragePaths`
 *   - rm the slice's bytes + variants + poster, then drop its manifest's byte
 *     fields (or the whole manifest when nothing else is in it)
 *   - record one history revision
 *
 * Does NOT own: HTTP, default-asset operations, ref scanning (overrides
 * carry no refs of their own).
 */
import type { ContentRoot } from '../content-root.js'
import type { HistoryProvider } from '../history.js'
import { recordWrite, type WrittenItem } from '../history-recorder.js'
import { selectorsEqual, selectorSuffix, type Selector } from '../schema/dimensions.js'
import type { StorageProvider } from '../types.js'
import { createContentRoot } from '../content-root.js'
import { rmIgnoreMissing } from '../providers/_rm-ignore-missing.js'
import { enumerateAssetStoragePaths } from './asset-paths.js'
import { AssetManifestNotFoundError, AssetStorageError } from './errors.js'
import { readManifest, writeLocaleManifest } from './manifest.js'
import { localeManifestVariantFor } from './manifest-locale.js'
import { overrideHasContent, withoutByteFields } from './locale-manifest-fields.js'

export interface RemoveOverrideInput {
  storage: StorageProvider
  assetsRoot: string
  /** Path prefix for site content (used for content-root construction). */
  siteDir: string
  assetName: string
  /** Selector identifying which override to remove. Must be non-null. */
  selector: Selector
  history?: HistoryProvider
  author?: string
  contentRoot?: ContentRoot
}

/**
 * Remove the override slice identified by `selector`. Throws:
 *   - `AssetManifestNotFoundError` — the asset doesn't exist OR the
 *     specific override doesn't exist on this asset
 *   - `AssetStorageError` — underlying rm failed
 */
export async function removeOverride(input: RemoveOverrideInput): Promise<void> {
  const defaultManifest = await readManifest(input.storage, input.assetsRoot, input.assetName)

  const paths = await enumerateAssetStoragePaths(input.storage, input.assetsRoot, defaultManifest)
  const slice = paths.overrides.find(s => selectorsEqual(s.selector, input.selector))
  if (!slice) {
    // Reuse the existing 404 — the override is, from the API's view,
    // a separate addressable resource that doesn't exist.
    throw new AssetManifestNotFoundError(`${input.assetName}${selectorSuffix(input.selector)}`)
  }

  // Removal-safe order for ONE slice: bytes + variants first, manifest
  // last. If interrupted mid-rm, an orphan manifest pointing at missing
  // bytes is the resolver-degrades-gracefully case; the reverse leaves
  // bytes the resolver can never reach (future GC reclaims).
  const bytePaths: string[] = []
  if (slice.bytes !== null) bytePaths.push(slice.bytes)
  bytePaths.push(...slice.variants)
  if (slice.poster !== undefined) bytePaths.push(slice.poster)

  const existing = await localeManifestVariantFor('embedded').read(
    input.storage,
    input.assetsRoot,
    input.assetName,
    input.selector,
  )
  const remaining = existing ? withoutByteFields(existing) : null
  const keepManifest = remaining !== null && overrideHasContent(remaining)
  const orderedPaths = keepManifest ? bytePaths : [...bytePaths, slice.manifest]

  const contentRoot = input.contentRoot ?? createContentRoot(input.storage, input.siteDir)

  if (input.history) {
    const items: WrittenItem[] = orderedPaths.map(path => ({ path, content: null }))
    if (keepManifest) items.push({ path: slice.manifest, content: `${JSON.stringify(remaining, null, 2)}\n` })
    await recordWrite({
      history: input.history,
      contentRoot,
      operation: 'save',
      author: input.author,
      items,
      message: `Remove ${input.assetName} override (${selectorSuffix(input.selector).slice(1)})`,
    })
  }

  for (const path of orderedPaths) {
    try {
      await rmIgnoreMissing(input.storage, path)
    } catch (err) {
      throw new AssetStorageError('delete', path, err)
    }
  }
  if (keepManifest) {
    await writeLocaleManifest(input.storage, input.assetsRoot, input.assetName, input.selector, remaining)
  }
}
