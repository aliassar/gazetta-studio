/**
 * Asset manifest I/O — reading and writing `{name}.asset.json` via a
 * `StorageProvider`. Pure delegation to the storage layer plus JSON
 * (de)serialization; no validation of the manifest itself (that's the
 * writer's job at creation time) and no dependency on the upload pipeline.
 *
 * Separation from the type:
 * - `schema/types.ts` owns the `AssetManifest` type (data shape)
 * - this file owns the I/O primitives (behavior)
 *
 * Separation from `ingest.ts`:
 * - ingest composes hash + manifest + storage during upload
 * - this module is used by ingest, the resolver, the library-list endpoint,
 *   and future delete/rename operations. It sits below all of them.
 */
import type { StorageProvider } from '../types.js'
import type { AssetManifest } from '../schema/types.js'
import { type Selector, selectorSuffix } from '../schema/dimensions.js'
import { AssetStorageError } from './errors.js'
import { readDefaultManifest } from './manifest-default.js'

/**
 * Where asset manifests live, relative to an `assets/` root.
 *
 * Default manifest:    `{name}.asset.json`
 * Locale variant:       `{name}.asset.{locale}.json`
 * Theme variant:        `{name}.asset.{theme}.json`
 * Locale + theme:       `{name}.asset.{locale}.{theme}.json`
 *
 * Selector ordering follows `DIMENSION_ORDER` from `schema/dimensions.ts`.
 * Pass `null` (or omit) for the default manifest.
 */
export function manifestPath(assetName: string, selector?: Selector | null): string {
  return `${assetName}.asset${selectorSuffix(selector ?? null)}.json`
}

/**
 * Where internal asset bytes live, given a name + 8-char hash + extension.
 *
 * Default bytes:        `{name}-{hash}.{ext}`
 * Locale bytes:          `{name}-{hash}.{locale}.{ext}`
 * Locale + theme bytes:  `{name}-{hash}.{locale}.{theme}.{ext}`
 *
 * The hash always describes the bytes at THIS path — locale-bytes overrides
 * have their own hash, distinct from the default's hash.
 */
export function assetBytesPath(assetName: string, hash: string, ext: string, selector?: Selector | null): string {
  const extPart = ext.startsWith('.') ? ext : `.${ext}`
  return `${assetName}-${hash}${selectorSuffix(selector ?? null)}${extPart}`
}

/**
 * Where a variant's bytes live, given name + hash + ext + target width
 * (and optional selector for locale/theme variants).
 *
 * Default variant:        `{name}-{hash}-{width}w.{ext}`
 * Locale variant:          `{name}-{hash}.{locale}-{width}w.{ext}`
 * Locale + theme variant:  `{name}-{hash}.{locale}.{theme}-{width}w.{ext}`
 *
 * Width suffix comes AFTER the selector suffix — the selector segments are
 * part of the file's identity (which override is this), the width is part
 * of the variant ladder for THAT identity. Owned here so the write side
 * (ingest) and read side (asset-paths, URL construction) can't drift —
 * change the scheme in one place.
 */
export function assetVariantBytesPath(
  assetName: string,
  hash: string,
  ext: string,
  width: number,
  selector?: Selector | null,
): string {
  const extPart = ext.startsWith('.') ? ext : `.${ext}`
  return `${assetName}-${hash}${selectorSuffix(selector ?? null)}-${width}w${extPart}`
}

/**
 * Where an animated image's first-frame poster lives, named like a
 * variant of the same bytes:
 *
 * Default poster:   `{name}-{hash}-poster.png`
 * Override poster:  `{name}-{hash}[.{locale}][.{theme}]-poster.png`
 *                   (`.fr-poster.png`, `.dark-poster.png`, `.fr.dark-poster.png`)
 */
export function assetPosterPath(assetName: string, hash: string, selector?: Selector | null): string {
  return `${assetName}-${hash}${selectorSuffix(selector ?? null)}-poster.png`
}

/**
 * Read an asset's default manifest. Thin alias for `readDefaultManifest`
 * — kept for callers that haven't migrated yet. New code should prefer
 * `readDefaultManifest` from `manifest-default.ts` directly so the
 * default-vs-locale distinction is explicit at the call site.
 */
export const readManifest = readDefaultManifest

/**
 * Write an asset manifest to storage. The storage provider's `writeFile` is
 * already atomic (see providers/_atomic-write.ts) — this function adds no
 * atomicity of its own, just serialization.
 */
export async function writeManifest(
  storage: StorageProvider,
  assetsRoot: string,
  manifest: AssetManifest,
): Promise<void> {
  const path = `${assetsRoot}/${manifestPath(manifest.name)}`
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`
  try {
    await storage.writeFile(path, serialized)
  } catch (err) {
    throw new AssetStorageError('write', path, err)
  }
}

/**
 * Write a locale-override manifest at `{name}.asset.{...selector}.json`.
 * Same atomicity contract as `writeManifest` (storage provider handles
 * write-then-rename atomicity); this function only serializes + dispatches.
 *
 * The locale manifest type isn't bound here — callers pass any
 * JSON-serializable shape that conforms to `LocaleOverrideManifest` or
 * `FontLocaleAdditiveManifest`. The validators in `manifest-locale.ts`
 * are responsible for read-side shape enforcement; the writer trusts
 * its caller.
 */
export async function writeLocaleManifest(
  storage: StorageProvider,
  assetsRoot: string,
  assetName: string,
  selector: Selector,
  manifest: object,
): Promise<void> {
  const path = `${assetsRoot}/${manifestPath(assetName, selector)}`
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`
  try {
    await storage.writeFile(path, serialized)
  } catch (err) {
    throw new AssetStorageError('write', path, err)
  }
}
