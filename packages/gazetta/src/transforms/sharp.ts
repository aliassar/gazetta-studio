/**
 * Default `TransformAdapter`: origin bytes + pre-generated variant ladder.
 *
 * Bytes are served from the target's storage via `assets/serve-route.ts`.
 * Variants are pre-generated at upload by sharp (see `assets/variants.ts`)
 * and listed in the manifest's `variants` array. Both URLs and srcset
 * descriptors are root-relative (`/assets/…`) and ignore `siteUrl`, so a
 * copy of a site on another host (staging) loads its own images, never
 * the production host's.
 *
 * Cache policy: `public, max-age=31536000, immutable`. Safe because
 * hash-in-path is content-addressed — new bytes mean a new URL, so
 * the URL's response is genuinely immutable.
 *
 * Single responsibility: wrap `buildAssetUrl` + `buildSrcset` from
 * `assets/url.ts` behind the `TransformAdapter` interface. No extra
 * logic — the adapter is the right shape for swap-out, and the URL
 * helpers stay reusable for tests and future adapters that compose
 * origin URLs (cloudflare prefixes them; imgproxy wraps them).
 */
import { buildAssetUrl, buildSrcset } from '../assets/url.js'
import type { AssetUrlInput, CachePolicy, TransformAdapter } from './adapter.js'

const IMMUTABLE_CACHE: CachePolicy = {
  cacheControl: 'public, max-age=31536000, immutable',
}

export interface SharpAdapterOptions {
  // Reserved for future use. The sharp adapter currently has no operator
  // knobs — variant ladder lives on the manifest, cache policy is fixed,
  // URLs are root-relative. Keeping the
  // signature `(opts?)` matches the Path X factory shape and leaves room
  // for future fields without a breaking change.
}

/**
 * Internal factory — constructs the runtime adapter. Operator-facing
 * `sharpAdapter()` wraps this. Kept public for tests and advanced wiring.
 */
export function createSharpAdapter(_opts: SharpAdapterOptions = {}): TransformAdapter {
  return {
    name: 'sharp',

    primaryUrl(input: AssetUrlInput): string {
      return buildAssetUrl({
        name: input.name,
        hash: input.hash,
        ext: input.ext,
        selector: input.selector,
        path: input.path,
      })
    },

    srcset(input: AssetUrlInput): string | null {
      if (input.variants.length === 0) return null
      return buildSrcset(input.variants)
    },

    cachePolicy(_input: AssetUrlInput): CachePolicy {
      return IMMUTABLE_CACHE
    },
  }
}

/**
 * Singleton sharp adapter shared by internal callers that need a default
 * (resolver fallback when target has no `transforms` configured). Operator
 * code should call the operator-facing `sharpAdapter()` factory exported
 * from `gazetta` — both produce the same instance shape; this constant
 * exists so the resolver doesn't construct a new one per render.
 */
export const defaultSharpAdapter: TransformAdapter = createSharpAdapter()
