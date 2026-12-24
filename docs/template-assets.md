# Template Assets

How to use Gazetta's media library from a template — schema declaration,
resolved shape, rendering, and the per-reference override surface.

This doc is the practical "I'm writing a template" guide; the author
side is in [content-assets.md](content-assets.md).

## Quickstart

A template that uses one image asset. In a project made with
`gazetta init`, save it as a new template (`templates/hero/` already
exists there):

```ts
// templates/asset-hero/index.ts
import { html, type TemplateFunction } from 'gazetta'
import { z } from 'zod'
import { embeddedAsset, type Content } from 'gazetta/schema'

export const schema = z.object({
  hero: embeddedAsset({ accept: ['image'] }),
  title: z.string(),
})

const render: TemplateFunction<Content<typeof schema>> = ({ content }) => {
  const hero = content?.hero
  return {
    html: html`
      <section>
        ${
          hero
            ? html`<img
                src="${hero.url}"
                ${hero.srcset ? html`srcset="${hero.srcset}" sizes="100vw"` : ''}
                alt="${hero.alt}"
                ${hero.width ? html`width="${hero.width}"` : ''}
                ${hero.height ? html`height="${hero.height}"` : ''}>`
            : ''
        }
        <h1>${content?.title ?? ''}</h1>
      </section>
    `,
    css: 'section img { display: block; max-width: 100%; height: auto; }',
    js: '',
  }
}

export default render
```

`content` is optional in `TemplateFunction`, so the template reads it
with `content?.`. `width` and `height` are written only when the size
is known, and `sizes` tells the browser how wide the image is drawn
(here the full viewport; use your layout's width).

To see it on a page:

1. Run `npx gazetta dev`, open the admin, and upload an image in the
   asset library (see [content-assets.md](content-assets.md)).
2. Add a component that uses the template to a page, in the admin or in
   the page's `page.json` (for example
   `sites/main/targets/local/pages/home/page.json`):

   ```json
   {
     "name": "banner",
     "template": "asset-hero",
     "content": {
       "hero": { "_asset": "my-image" },
       "title": "Hello"
     }
   }
   ```

   In the admin, the `hero` field opens the asset picker; the reference
   it saves is the `{ "_asset": "my-image" }` shown here.

Four things make this work:

1. **`embeddedAsset({ accept: ['image'] })`** — schema helper that
   declares "this field is an asset reference; the picker should only
   show images." Authors see a picker UI with the image filter applied;
   the page manifest stores `{ "_asset": "my-image" }`.
2. **`Content<typeof schema>`** — type utility that walks the Zod
   schema and swaps reference shapes for resolved shapes. The template
   sees `{ url, srcset, width, height, alt, ... }` instead of
   `{ "_asset": "my-image" }`.
3. **`content.hero.url`** — at render time, the resolver has already
   read the asset manifest and constructed the URL.
4. **`` html`…` ``** — the escaping template tag from `gazetta`. An
   `alt` can contain `"` (typed by an author, or filled in by an AI
   suggestion), which would end the attribute early; the tag escapes
   every interpolated value except `raw()` and rendered children,
   which it inserts as they are. Outside the tag, escape a value yourself
   with `escapeHtml()`, also exported from `gazetta`.

## Schema helpers

Three helpers exposed by `gazetta/schema`:

| Helper | Asset kind | Use for |
|---|---|---|
| `embeddedAsset()` | image / audio / video (not available yet) | `<img>`, `<video>`, `<audio>` — anything rendered inline |
| `downloadable()` | document (PDF, ZIP, etc.) | `<a href download>` — links offered for download |
| `fontAsset()` | font | `@font-face` declarations |

What can be uploaded today: images (JPEG, PNG, SVG, GIF) and audio
(MP3, WAV, FLAC, Opus, AAC, M4A, OGG), up to 50 MB per file by default
(`targets.<name>.assets.maxBytes` changes it). Video, documents and
fonts are **not available yet**: they can't be uploaded, so
`downloadable()` and `fontAsset()` fields have nothing to pick. Their
reference below describes the planned shape.

### `embeddedAsset(options)`

```ts
embeddedAsset({
  accept?: AcceptFilter[]         // ['image'], ['image/png'], ['image/']
  altOverride?: boolean           // not available yet: no effect
  altRequired?: boolean           // default false; blocks a save that adds a reference without alt
  focalPointOverride?: boolean    // not available yet: no effect
})
```

`altOverride` and `focalPointOverride` are not available yet: they're
accepted, but nothing reads them. `altRequired` blocks saving; see
[Required alt at the schema level](#required-alt-at-the-schema-level).

`accept` is the picker filter. Three forms:
- **kind name** — `'image'`, `'video'`, `'audio'`, `'document'`, `'font'`, `'other'`
- **MIME prefix** — `'image/'` (everything starting `image/`)
- **exact MIME** — `'image/svg+xml'`

Multiple entries OR-merge: `accept: ['image', 'video']` means images
*or* videos.

### `downloadable(options)`

```ts
downloadable({
  accept?: AcceptFilter[]
  titleOverride?: boolean         // not available yet: no effect
  descriptionOverride?: boolean   // not available yet: no effect
})
```

For PDF / ZIP / DOCX / etc. links the visitor downloads. Not available
yet: documents can't be uploaded.

### `fontAsset(options)`

```ts
fontAsset({
  accept?: ('woff2' | 'woff' | 'ttf' | 'otf')[]
  variable?: boolean              // not available yet: no effect
})
```

Not available yet: fonts can't be uploaded, and the picker matches
`accept` against kind names and MIME types, so `'woff2'` matches no
asset. Fonts compose differently: each locale variant *adds* a `@font-face`
entry to the union (rather than overriding bytes), and the resolved
shape carries every variant the asset has registered.

## Resolved shapes

The template receives the resolved shape — never the raw `{_asset}`
reference. The resolver does this work between manifest read and
template invocation.

### `ResolvedEmbeddedAsset`

```ts
type ResolvedEmbeddedAsset = {
  url: string                              // root-relative (/assets/…) with the default sharp adapter; absolute with the cloudflare adapter (see transform-adapters.md)
  srcset: string | null                    // null for SVG, images narrower than 400 px, and animated (except with the cloudflare adapter)
  width: number | null
  height: number | null
  duration: number | null                  // video / audio / animated images
  animated: boolean                        // GIF/APNG/animated WebP/AVIF
  poster: string | null                    // first-frame URL for animated
  alt: string                              // ALWAYS a string (resolver folds null → '')
  focalPoint: { x: number; y: number } | null
  mime: string
}
```

Notes:
- **`alt` is always a string.** The three-state model (`string`, `''`,
  `null`) lives at the manifest layer; the resolver folds `null` to
  `''` so templates can write `` html`alt="${content.hero.alt}"` `` without conditional
  logic. Decorative images render `alt=""` — correct per WCAG.
- **`srcset` is null when there's nothing useful to put in it.** SVG
  is vector; animated images don't have a width ladder; an image
  narrower than 400 px, the smallest variant width, has no variants.
- **`focalPoint` defaults to null.** Templates that crop to non-original
  aspect ratios use this — `object-position: ${x*100}% ${y*100}%` puts
  the subject in frame.

### `ResolvedDownloadableAsset`

```ts
type ResolvedDownloadableAsset = {
  url: string
  title: string                            // per-reference title, else the asset's name
  description: string | null
  size: number | null
  mime: string
}
```

### `ResolvedFontAsset`

Not available yet: fonts can't be uploaded. The shape and sample below
are the planned contract.

```ts
type ResolvedFontAsset = {
  cssName: string                          // stable family name, owned by Gazetta
  variants: Array<{
    url: string
    format: 'woff2' | 'woff' | 'ttf' | 'otf'
    weight: number | 'variable'
    style: 'normal' | 'italic'
    unicodeRange: string | null            // per-variant range for multi-script
    mime: string
  }>
}
```

Templates emit one `@font-face` per variant + a `font-family` rule
referencing `cssName`. Inside a render function, after checking
`content?.bodyFont`:

```ts
css: content.bodyFont.variants.map(v => `
  @font-face {
    font-family: '${content.bodyFont.cssName}';
    src: url('${v.url}') format('${v.format}');
    font-weight: ${v.weight};
    font-style: ${v.style};
    ${v.unicodeRange ? `unicode-range: ${v.unicodeRange};` : ''}
  }
`).join('') + `
  body { font-family: '${content.bodyFont.cssName}', sans-serif; }
`
```

Browser picks the right variant per character based on `unicode-range`
— same pattern as Google Fonts' multi-script families.

### Missing assets

When a reference names an asset that doesn't exist (deleted, or never
uploaded), the template gets a placeholder in the embedded shape, and
the resolver logs a warning:

```ts
{ url: '/assets/__missing__.svg', srcset: null, width: null, height: null,
  duration: null, animated: false, poster: null, alt: '', focalPoint: null,
  mime: 'image/svg+xml' }
```

So templates shouldn't assume fields of another shape (such as a font's
`variants`) are present. Site health and `gazetta validate` report the
missing asset.

## Per-reference overrides

A reference can carry its own `alt` and `focalPoint`, on top of the
asset's defaults. They're stored in the reference, in the `content` of
the component under `components` in the page's `page.json`:

```json
{
  "hero": {
    "_asset": "home-banner",
    "alt": "Headline image for the homepage",
    "focalPoint": { "x": 0.3, "y": 0.4 }
  }
}
```

The admin can't set them yet (not available yet): the picker saves
`{ "_asset": … }` only, so set them by editing the page JSON. The
resolver honours them.

The resolver merges per-ref → asset → null, in that order, for both
alt and focal point. For alt:
- Per-ref `alt: "string"` wins → resolved alt is that string
- Per-ref `alt` absent → fall back to asset's `alt`
- Asset `alt: null` → resolved alt is `""` (decorative — and the
  admin's library card surfaces a "no alt" badge to nag the author)

Templates don't need to know which layer won; they just read
`content.hero.alt`.

## Type utility: `Content<T>`

`Content<T>` takes a Zod schema (or its `z.infer` type) and swaps
fields built with the helpers:

| Field built with | → | Resolved shape |
|---|---|---|
| `embeddedAsset()` | → | `ResolvedEmbeddedAsset` |
| `downloadable()` | → | `ResolvedDownloadableAsset` |
| `fontAsset()` | → | `ResolvedFontAsset` |
| Anything else | → | unchanged |

Only helper-built fields are mapped: an object you write yourself with
an `_asset` key stays as it is. Recursive — works inside arrays (which
become `readonly`) and nested objects:

```ts
// templates/gallery/index.ts
import { html, type TemplateFunction } from 'gazetta'
import { z } from 'zod'
import { embeddedAsset, type Content } from 'gazetta/schema'

export const schema = z.object({
  gallery: z.array(
    z.object({
      photo: embeddedAsset({ accept: ['image'] }),
      caption: z.string(),
    }),
  ),
})

type C = Content<typeof schema>
// type C = {
//   gallery: readonly { photo: ResolvedEmbeddedAsset; caption: string }[]
// }

const render: TemplateFunction<C> = ({ content }) => ({
  html: html`<ul>${(content?.gallery ?? []).map(
    item => html`<li><img src="${item.photo.url}" alt="${item.photo.alt}"> ${item.caption}</li>`,
  )}</ul>`,
  css: '',
  js: '',
})

export default render
```

## Custom field hookups

Custom fields (`.meta({ field })` with a component in `admin/fields/`)
can't be used on asset fields: the editor always renders a field built
with `embeddedAsset()`, `downloadable()` or `fontAsset()` with its
asset picker and ignores the `field` key. Use custom fields for the
template's other fields.

## Common patterns

### Optional asset

```ts
// templates/optional-hero/index.ts
import { html, type TemplateFunction } from 'gazetta'
import { z } from 'zod'
import { embeddedAsset, type Content } from 'gazetta/schema'

export const schema = z.object({
  hero: embeddedAsset({ accept: ['image'] }).optional(),
})

const render: TemplateFunction<Content<typeof schema>> = ({ content }) => ({
  html: content?.hero
    ? html`<img src="${content.hero.url}" alt="${content.hero.alt}">`
    : '',
  css: '',
  js: '',
})

export default render
```

### Multiple aspect-ratio crops

The browser does the cropping via `object-position` driven by the
focal point. `<picture>` is inline by default, so it needs
`display: block` for `aspect-ratio` to apply, and the `<img>` fills it.
Inside a render function, after checking `content?.hero`:

```ts
html: html`
  <picture style="display: block; aspect-ratio: 16/9">
    <img
      src="${content.hero.url}"
      srcset="${content.hero.srcset ?? ''}"
      style="display: block; width: 100%; height: 100%; object-fit: cover; object-position: ${
        content.hero.focalPoint
          ? `${content.hero.focalPoint.x * 100}% ${content.hero.focalPoint.y * 100}%`
          : '50% 50%'
      }"
      alt="${content.hero.alt}">
  </picture>
`
```

The library's detail-pane focal-point editor previews these exact
crops live, so authors see the same result you'll render.

### Required alt at the schema level

```ts
embeddedAsset({ accept: ['image'], altRequired: true })
```

Saving refuses a page or fragment when the save adds a reference in
this field, on the item itself or any component in it, that has no
alt: neither on the reference nor as the asset's default alt. An empty
alt (decorative) counts as set. A reference that was already missing
alt before the save doesn't block it; it shows in Site health and
fails `gazetta validate`.

## Things to avoid

- **Don't store the URL directly in content.** Always use `_asset`
  references. URLs change when bytes change (the hash is in the URL);
  rename rewrites references; replace-and-delete tracks references.
  Hard-coded URLs break all three.
- **Don't fall back to `<img>` shape for non-images.** `embeddedAsset`
  filters by `accept` for a reason; rendering a PDF asset with an
  `<img>` tag produces a broken image. (`downloadable()`, for files
  that should link, is not available yet.)
- **Don't normalize `content.hero.alt` yourself.** The resolver does
  the three-state → string fold. If you see `null`, something upstream
  is broken; file a bug rather than working around it.

## See also

- [Media design notes](https://github.com/gazetta-studio/gazetta-studio/blob/main/.claude/rules/design-media.md) on GitHub — the design model, including features not built yet
- [content-assets.md](content-assets.md) — author-facing guide
- [migrate-to-assets.md](migrate-to-assets.md) — migrating from `z.string()` URLs
- [transform-adapters.md](transform-adapters.md) — switching image delivery (sharp → Cloudflare)
