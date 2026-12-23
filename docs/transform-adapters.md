# Transform Adapters

How Gazetta delivers asset images to browsers — what the default does,
when to switch to a CDN-side resizer, and how to plug in your own.

## What an adapter does

Every target has a transform adapter. The adapter owns three coupled
concerns:

| Concern | Question it answers |
|---|---|
| **URL composition** | What URL points to this asset's bytes? |
| **`srcset` semantics** | Which widths are available, and how do clients pick? |
| **Cache policy** | What `Cache-Control` (and optional `Vary`) header should the asset-serve route emit? |

Co-locating these on one interface means future adapters with non-trivial
delivery (signed URLs, format negotiation, server-side proxying) plug in
without spreading knowledge across the codebase.

## Shipped adapters

Publishing renders a target's pages and fragments with its adapter, and
`gazetta dev` and `gazetta serve` on an ESI target take the cache headers
for `/assets/*` from it. `gazetta serve` on a static target sends
`public, max-age=31536000, immutable`, the policy both shipped adapters
return.

| Adapter | Primary URL | `srcset` | Cache policy | Use when |
|---|---|---|---|---|
| **`sharp` (default)** | `/assets/hero-{hash}.jpg` (root-relative, even when the target sets `siteUrl`) | Pre-generated ladder from manifest variants | `public, max-age=31536000, immutable` | You're the image origin; sharp ran at upload to generate variants |
| **`cloudflare`** | `https://{zone}/cdn-cgi/image/format=auto/{siteUrl}/assets/hero-{hash}.jpg` | On-the-fly width variants via `width=N` param | `public, max-age=31536000, immutable` | Cloudflare is in front of your site and you want AVIF/WebP/JPEG chosen per browser |

### Default behavior: `sharp`

If a target's `site.config.ts` doesn't declare `transforms`, the `sharp`
adapter is used. Origin URLs, content-addressed by hash. Variants
generated at upload time and stored as separate files
(`hero-{hash}-400w.jpg`, `-800w.jpg`, etc.) — the browser picks via
`srcset`. URLs stay root-relative even when the target sets `siteUrl`,
so a staging copy of the site loads its own images.

```ts
// site.config.ts
import { defineSite, r2Storage } from 'gazetta'

export default defineSite({
  name: 'My Site',
  targets: {
    production: {
      environment: 'production',
      storage: r2Storage({
        accountId: process.env.R2_ACCOUNT_ID!,
        bucket: 'site-prod',
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      }),
      siteUrl: 'https://example.com',
      // transforms: not declared → sharp adapter is used
    },
  },
})
```

### Switching to `cloudflare`

Cloudflare's image transformations resize and convert images at the
edge: the CDN serves format-negotiated, width-resized copies of the
original. Uploads still store the sharp variant ladder whatever the
target's adapter, so switching back later needs no re-upload; pages
rendered with `cloudflare` just don't link to those files.

The target must set `siteUrl` to an absolute `http(s)` URL: Cloudflare
fetches the original bytes from `{siteUrl}/assets/…`. Without it,
loading `site.config.ts` fails with a message naming the target. The
adapter doesn't depend on the storage: any storage the site is served
from works.

```ts
// site.config.ts
import { defineSite, r2Storage, cloudflareAdapter } from 'gazetta'

export default defineSite({
  name: 'My Site',
  targets: {
    production: {
      environment: 'production',
      storage: r2Storage({
        accountId: process.env.R2_ACCOUNT_ID!,
        bucket: 'site-prod',
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      }),
      siteUrl: 'https://cdn.example.com',
      transforms: cloudflareAdapter({
        zone: 'cdn.example.com',
      }),
    },
  },
})
```

Before publishing with it, set up Cloudflare
([transform images](https://developers.cloudflare.com/images/transform-images/)):

- Enable transformations on the zone (Images > Transformations in the
  dashboard). Until then, `/cdn-cgi/image/` URLs don't resize.
- By default Cloudflare only transforms images from the same zone. If
  `siteUrl` is on a different host than `zone`, allow it as a source in
  the zone's transformation settings.
- Check your plan's limits: transformations are billed per unique
  transformation per month, and a Free plan zone gets 5,000 a month,
  after which new ones fail with error 9422
  ([pricing](https://developers.cloudflare.com/images/pricing/)).

URLs become:

```
# Default
https://cdn.example.com/cdn-cgi/image/format=auto/https://cdn.example.com/assets/hero-a3b2c1d4.jpg

# srcset entries, up to the image's own width
https://cdn.example.com/cdn-cgi/image/format=auto,width=400/https://cdn.example.com/assets/hero-a3b2c1d4.jpg 400w
https://cdn.example.com/cdn-cgi/image/format=auto,width=800/https://cdn.example.com/assets/hero-a3b2c1d4.jpg 800w
...
```

Only raster images (JPEG, PNG, GIF) go through `/cdn-cgi/image/`.
Audio, documents, fonts and SVG get the plain origin URL and no
`srcset`. Cloudflare caches the transformed images itself, so the
adapter sets no `Vary` header.

## Trade-offs

| Property | `sharp` | `cloudflare` |
|---|---|---|
| Stored files per image | Original plus up to 4 smaller widths | The same: uploads write the ladder either way |
| Egress | Origin per request | Cloudflare's edge caches everything |
| Format auto-negotiation | No (fixed at upload) | Yes (AVIF/WebP/JPEG per Accept) |
| Transformation cost | None | Cloudflare bills each unique transformation per month |
| Works without Cloudflare | Yes | No |
| Predictable URLs | Yes | Yes (URL shape is documented) |
| Origin bandwidth | Browsers fetch from origin (or origin CDN) | Browsers fetch from Cloudflare; origin reads only on cache miss |

**Use sharp when:**
- You're not on Cloudflare
- Storage is cheap (Cloudflare R2, S3 with reserved capacity, etc.)
- You don't need automatic format negotiation
- Your traffic is small enough that egress costs aren't a concern

**Use cloudflare when:**
- You're on Cloudflare anyway
- You want automatic AVIF/WebP/JPEG selection
- You want widths and formats chosen at the edge rather than at upload
- Your plan's transformation allowance covers your images

## When variants are skipped

Both adapters skip the variant ladder for:

- **Vector formats (SVG)** — they scale on the browser; a width ladder
  is meaningless. `srcset` is `null`.
- **Animated GIFs and PNGs** with `sharp` — the variant generator
  doesn't preserve animation. `srcset` is `null`; templates render the
  original bytes. The `cloudflare` adapter keeps the srcset for
  animated GIFs: Cloudflare resizes them and keeps the frames.
- **Images narrower than 400 pixels** — no width in the ladder is
  smaller than the image. `srcset` is `null`.

Single-frame GIFs, JPEGs and PNGs at least 400 pixels wide get the
ladder. Audio gets no `srcset`.

## Other adapters

Only `sharp` and `cloudflare` ship. Adapters for imgproxy (self-hosted
resizing with signed URLs), Cloudinary and imgix are ideas, with no
issue tracking them yet.

### Writing your own adapter

The interface is in
[`packages/gazetta/src/transforms/adapter.ts`](../packages/gazetta/src/transforms/adapter.ts):

```ts
interface TransformAdapter {
  readonly name: string
  primaryUrl(input: AssetUrlInput): string
  srcset(input: AssetUrlInput): string | null
  cachePolicy(input: AssetUrlInput): CachePolicy
}
```

`AssetUrlInput` carries everything URL/cache decisions need:

```ts
interface AssetUrlInput {
  name: string
  hash: string
  ext: string
  selector: ReadonlyMap<'locale' | 'theme', string> | null  // which language or theme version, null for the default
  siteUrl?: string               // the target's siteUrl
  variants: readonly { width: number; path: string; size: number }[]
  width: number | null
  height: number | null
  path?: string                  // set for a file stored with the bytes, such as a poster
}
```

`primaryUrl` also builds the URL of an animated image's first-frame
poster. For that call `path` is the poster's file relative to the
assets root (`hero-a3b2c1d4-poster.png`) and `ext` is its extension
(`png`); `name`, `hash` and `selector` are still those of the image it
was taken from. Build the URL from `path` when it's set.

`TransformAdapter`, `AssetUrlInput` and `CachePolicy` are exported
from `gazetta` as types.

An adapter that needs an absolute URL reads `siteUrl`; one that
serves root-relative URLs ignores it, as sharp does. There is no hook
for an adapter to add its own server routes yet; it arrives with the
first adapter that needs one (imgproxy).

Implementations are user-facing factory calls — operators import the factory from `gazetta` (or from a plugin package) and assign the returned `TransformAdapter` instance directly to `target.transforms`. The internal builder simply trusts whatever instance was assigned (it's already constructed at config-eval time):

```ts
// Operator-facing usage
import { sharpAdapter, cloudflareAdapter } from 'gazetta'
// import { imgproxyAdapter } from '@example/imgproxy-adapter'  // future / plugin

targets: {
  production: {
    transforms: cloudflareAdapter({ zone: 'cdn.example.com' }),
    // or transforms: sharpAdapter() to use the default explicitly
  },
}
```

## Per-target choice, not site-wide

Adapters are per target. You can run `local` and `staging` with
sharp, `production` with cloudflare:

```ts
// site.config.ts
import { defineSite, filesystemStorage, cloudflareAdapter } from 'gazetta'

export default defineSite({
  name: 'My Site',
  targets: {
    local: {
      storage: filesystemStorage(),
      editable: true,
      // sharp default
    },

    staging: {
      environment: 'staging',
      storage: filesystemStorage({ path: './dist/staging' }),
      // sharp default
    },

    production: {
      environment: 'production',
      storage: filesystemStorage({ path: './dist/production' }),
      siteUrl: 'https://example.com',
      transforms: cloudflareAdapter({ zone: 'example.com' }),
    },
  },
})
```

The publish pipeline pushes the same bytes to all targets and renders
each target's pages with its own adapter. `gazetta serve` on an ESI
target takes the `/assets/*` cache headers from the served target's
adapter, and `gazetta dev` from the editing target's.

## Cache invalidation

Hash-in-path means URLs change whenever bytes change — `hero-a3b2c1d4.jpg`
is a different URL from `hero-d5e6f7a8.jpg`. Cache invalidation is
automatic: replace bytes → new hash → new URL → new cache entry.
Browsers and CDNs that have the old URL cached keep it, which is
harmless: pages point at the old URL only until they're published
again with the new one.

No cache purging. No query strings. No `?v=2` tricks.

## Common questions

### Why not just use Cloudflare Pages / Vercel Image / Astro Image?

Those are framework- or host-specific. Gazetta serves sites from the
Cloudflare worker or Node's `gazetta serve`, on any storage provider,
and the adapter is chosen per target: filesystem storage in dev and
Cloudflare delivery in production, for example.

### What about `format=auto` breaking my CSP?

With `format=auto`, Cloudflare picks the format per request. Browsers handle
content-negotiation per Accept; CSP doesn't care about response body
shape. If your CSP restricts `img-src`, the adapter's URL host (the
zone you configured) needs to be in the allowlist — but that's the
host part, which doesn't change per-request.

### How do I migrate from sharp to cloudflare without re-uploading?

You don't. The bytes on origin are the same — the adapter swap just
changes how URLs are constructed. Pages reference assets by name (not
URL), but published pages hold the URLs they were rendered with, and
changing the adapter doesn't mark them changed. After switching, run
`gazetta publish <target> --force` once so every page is rendered with
the new adapter.

### How do I switch back to sharp?

Remove the `transforms` block from `site.config.ts` and run
`gazetta publish <target> --force`. The
`sharp` adapter is the default and uses the variants generated at
upload time, which uploads write whatever the adapter.

## See also

- [template-assets.md](template-assets.md) — for template developers
- [content-assets.md](content-assets.md) — for content authors
- [migrate-to-assets.md](migrate-to-assets.md) — migrating from string URLs
