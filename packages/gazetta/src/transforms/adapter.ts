/**
 * TransformAdapter — delivery strategy for asset bytes.
 *
 * An adapter owns two coupled concerns:
 *   1. URL composition for the primary asset URL and srcset (where
 *      different from the origin's pre-generated ladder)
 *   2. Cache policy for the URLs it produces (since cache semantics
 *      depend on whether bytes are origin-served vs CDN-served)
 *
 * A proxy adapter that mediates delivery through our origin (imgproxy)
 * would also need server-side routes; that hook is added with the first
 * such adapter.
 *
 * # Why both on one interface
 *
 * URL + cache + delivery are coupled. The hardcoded
 * `Cache-Control: immutable` in the serve-route was correct for the
 * sharp adapter but wrong for any adapter that signs URLs with a
 * short-TTL HMAC (future imgproxy) or routes through a CDN with its
 * own cache (cloudflare). Co-locating the policy with the URL builder
 * keeps the contract honest.
 *
 * # Why required (not optional) in the resolver context
 *
 * Adapter is always present. Resolver code paths don't branch on
 * "does an adapter exist" — the factory at boot constructs one
 * (defaulting to `sharpAdapter`), and every URL goes through it.
 * Eliminates the conditional URL construction throughout the resolver.
 */
import type { Selector } from '../schema/dimensions.js'
import type { AssetVariant } from '../schema/types.js'

/**
 * Input for adapter URL builders. Carries everything an adapter could
 * possibly need; concrete adapters pick what they use. The sharp
 * adapter reads `variants` for srcset; the cloudflare adapter reads
 * `width`/`height` to skip upscaling but ignores `variants`.
 */
export interface AssetUrlInput {
  /** Asset name (the canonical identifier). */
  name: string
  /** 8-char SHA-256 prefix of the bytes. For locale-bytes overrides this is the override's hash. */
  hash: string
  /** File extension without the dot (e.g., 'jpg'). */
  ext: string
  /** Selector identifying which override these bytes are (null = default). */
  selector: Selector | null
  /** Optional site URL — absolute prefix for cross-origin delivery. */
  siteUrl?: string
  /** Pre-generated variants from the manifest. Adapters that ignore this (cloudflare) don't read it. */
  variants: readonly AssetVariant[]
  /** Source width in pixels. Null for non-images. */
  width: number | null
  /** Source height in pixels. Null for non-images. */
  height: number | null
  /**
   * Set when the URL is for a file stored alongside the bytes rather
   * than the bytes themselves: the file's path relative to the assets
   * root, such as an animated image's poster (`hero-a3b2c1d4-poster.png`).
   * `hash` and `selector` still describe the bytes it belongs to, and
   * `ext` is this file's extension.
   */
  path?: string
}

/**
 * Cache headers an adapter dictates for the URLs it produced. The
 * asset-serve route applies these when serving origin bytes; CDN
 * adapters return the same policy for documentation (the CDN owns
 * actual caching, but the origin response still carries headers
 * because the CDN re-emits or honors them depending on config).
 */
export interface CachePolicy {
  /** `Cache-Control` header value. */
  cacheControl: string
  /** Optional `Vary` header (theme/locale-aware delivery, format negotiation). */
  vary?: string
}

/**
 * Delivery strategy for asset bytes. Per-target — wired into the
 * resolver context at boot via the `transforms` factory.
 */
export interface TransformAdapter {
  /** Stable identifier — used in telemetry, logs, and adapter selection. */
  readonly name: string

  /**
   * Build the primary URL for an asset's bytes-of-record. This is the
   * URL that goes into `<img src>`, `<a href>`, or `@font-face src`.
   */
  primaryUrl(input: AssetUrlInput): string

  /**
   * Build a `srcset` string for responsive image delivery, OR return
   * null when responsive delivery isn't supported (non-image assets,
   * or images with no variant ladder).
   *
   * Adapter decides ladder semantics:
   *   - sharp adapter reads `input.variants` (pre-generated at upload)
   *   - cloudflare adapter generates ladder from a width set the
   *     adapter chooses (typically 400/800/1200/1600)
   */
  srcset(input: AssetUrlInput): string | null

  /**
   * Cache policy for a URL this adapter produced. Returned headers
   * are applied by whichever serving layer handles the URL — origin
   * route for origin-served adapters, propagated to CDN config for
   * upstream adapters.
   */
  cachePolicy(input: AssetUrlInput): CachePolicy
}
