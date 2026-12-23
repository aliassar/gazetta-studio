# Migrating from String URLs to Asset References

If your templates currently use `z.string()` for image URLs, this is
the path to move those fields to `embeddedAsset()` and Gazetta's asset
library.

## What changes

| Aspect | Before (string URL) | After (asset reference) |
|---|---|---|
| Schema | `z.string()` | `embeddedAsset({ accept: ['image'] })` |
| Author UI | Plain text input | Asset library picker |
| Stored content | `{ "image": "/images/hero.jpg" }` | `{ "image": { "_asset": "hero" } }` |
| Template receives | `string` | `ResolvedEmbeddedAsset` (`url`, `srcset`, `width`, `height`, `alt`, …) |
| Accepted files | Anything at the URL | JPEG, PNG, GIF and SVG images (and audio); WebP and AVIF can't be uploaded yet |
| Replace bytes | Re-upload, rename file, hunt references | **Replace file** in the asset's detail pane keeps its name, alt, focal point and uses |
| Variants | Manual (separate uploads) | Up to 4 widths (400, 800, 1200, 1600 px), never wider than the original; none for SVG or animated GIF |
| Alt | Hardcoded in template OR a separate string field | On the asset: text, decorative, or not set. A per-reference alt is stored and rendered, but the admin can't set it yet |
| Locale-specific bytes | Separate URLs per locale | One asset name, optional per-locale byte overrides |

`z.string()` continues to work — the migration is per-template, on
your timeline.

## Step-by-step recipe

### 1. Pick a template to migrate first

Start small. A template that has one image field and is used on a
handful of pages is easier to validate than a template with five
image fields used across the whole site.

### 2. Update the schema

Change the field from `z.string()` to `embeddedAsset(...)`, and import
`Content` alongside it:

```diff
 // templates/hero/index.ts
 import { z } from 'zod'
 import { html, type TemplateFunction } from 'gazetta'
+import { embeddedAsset, type Content } from 'gazetta/schema'

 export const schema = z.object({
-  image: z.string(),
+  image: embeddedAsset({ accept: ['image'] }),
   title: z.string(),
 })
```

### 3. Update the type signature

Wrap the schema in `Content<>`:

```diff
-const render: TemplateFunction<z.infer<typeof schema>> = ({ content }) => ({
+const render: TemplateFunction<Content<typeof schema>> = ({ content }) => ({
```

This swaps `image: string` for `image: ResolvedEmbeddedAsset` so the
template body sees the resolved shape.

### 4. Update the render body

Templates that did `<img src="${content?.image}">` now read structured
fields. `content` can be undefined (a component saved before its
fields were filled), so read it with `content?.`. The whole file after
the migration:

```ts
// templates/hero/index.ts
import { z } from 'zod'
import { html, type TemplateFunction } from 'gazetta'
import { embeddedAsset, type Content } from 'gazetta/schema'

export const schema = z.object({
  image: embeddedAsset({ accept: ['image'] }),
  title: z.string(),
})

const render: TemplateFunction<Content<typeof schema>> = ({ content }) => ({
  html: html`
    <img
      src="${content?.image.url ?? ''}"
      srcset="${content?.image.srcset ?? ''}"
      sizes="100vw"
      alt="${content?.image.alt ?? ''}"
      width="${content?.image.width ?? ''}"
      height="${content?.image.height ?? ''}">
    <h1>${content?.title ?? ''}</h1>
  `,
  css: '',
  js: '',
})

export default render
```

The minimum migration is `${content?.image}` → `${content?.image.url}`.
`srcset` only helps when `sizes` says how wide the image is shown; set
it to your layout (the starter's `asset-hero` template uses
`(max-width: 72rem) 100vw, 72rem`). `width`, `height` and `alt`
improve layout stability and accessibility.

Build the markup with the `html` tag from `gazetta`: it escapes `url`
and `alt`, so an `alt` containing `"` can't end the attribute early.
See [Escaping content](templates.md#escaping-content).

### 5. Upload the existing images to the library

Each image becomes one asset, however many pages use it. String image
URLs in a Gazetta site usually point at another host (Gazetta has no
folder of static files it publishes as is), so download each image
first, then upload it. Do this before editing any page: a save that
references an asset that isn't in the library yet is refused.

1. **Name the files before uploading.** An asset's name is its file
   name without the extension, lowercased, with other characters
   turned into `-` (`Hero Banner.jpg` becomes `hero-banner`), and the
   admin has no Rename button yet. Give every file a unique
   base name: `/images/home/hero.jpg` and `/images/blog/hero.jpg` would
   both become `hero`, and uploading a file whose name already exists
   replaces that asset's image on every page that uses it (with
   another language active, the admin asks whether to replace it or
   add a version for that language).
2. Open the asset library with `Cmd+L` (macOS) or `Ctrl+L` (Windows,
   Linux).
3. Drag the files into the upload zone. Clicking it opens a file
   picker that offers only JPEG and PNG; GIF and SVG files work by
   drag and drop.
4. Add alt text in the upload row (or skip and edit it later in the
   asset's detail pane).

### 6. Update each page's content

The field usually belongs to a component in a page's `components`
list. Change its value from the URL string to the asset reference:

```diff
 // sites/<name>/targets/local/pages/home/page.json
 {
   "template": "page-default",
   "route": "/",
   "components": [
     {
       "name": "hero",
       "template": "hero",
       "content": {
-        "image": "/images/hero.jpg",
+        "image": { "_asset": "hero" },
         "title": "Welcome"
       }
     }
   ]
 }
```

Translations (`page.<locale>.json`) and fragments (`fragment.json`,
`fragment.<locale>.json`) that use the template need the same edit. If
there are many, one command can do it. Run it from the project folder;
it works with both GNU sed (Linux, most CI) and BSD sed (macOS):

```sh
# Replace "image": "/images/hero.jpg" with "image": { "_asset": "hero" }
# in every page and fragment manifest, translations included
find sites/<name>/targets/local \( -name 'page*.json' -o -name 'fragment*.json' \) \
  -exec sed -i.bak 's|"image": "/images/hero.jpg"|"image": { "_asset": "hero" }|g' {} + &&
  find sites/<name>/targets/local -name '*.json.bak' -delete
```

(Real migrations will rarely fit in one sed replacement; the spirit
is "edit the JSON, don't write a CMS migration tool.")

### 7. Verify

Run `gazetta validate`. It lists every page or fragment that
references an asset that isn't in the library, naming the asset, and
every migrated field that still holds a string. Then run
`gazetta dev` and open each migrated page: a reference to a missing
asset doesn't fail the render, it shows as a broken image whose URL is
`/assets/__missing__.svg`.

### 8. Repeat per template

`embeddedAsset` and `z.string()` coexist fine in the same site —
authors will see the picker for migrated fields and a text input for
unmigrated ones. Migrate at your pace.

## Variations

### Field used for downloads, not images

`downloadable()` declares a field for a file visitors download, and
templates receive `{ url, title, description, size, mime }`. It isn't
usable yet: documents (PDF, ZIP, Word and so on) can't be uploaded,
and every upload is an embedded asset, so a `downloadable()` field has
nothing to pick. Keep download links as `z.string()` for now.

### Optional asset

```diff
-image: embeddedAsset({ accept: ['image'] })
+image: embeddedAsset({ accept: ['image'] }).optional()
```

The render body becomes conditional:

```ts
// templates/hero/index.ts
import { z } from 'zod'
import { html, type TemplateFunction } from 'gazetta'
import { embeddedAsset, type Content } from 'gazetta/schema'

export const schema = z.object({
  image: embeddedAsset({ accept: ['image'] }).optional(),
  title: z.string(),
})

const render: TemplateFunction<Content<typeof schema>> = ({ content }) => ({
  html: content?.image
    ? html`<img src="${content.image.url}" alt="${content.image.alt}">`
    : '',
  css: '',
  js: '',
})

export default render
```

### Required-alt enforcement

Mark the field `altRequired: true`:

```ts
embeddedAsset({ accept: ['image'], altRequired: true })
```

A save that adds a reference without alt in this field is refused;
references already missing alt show in Site health and fail
`gazetta validate` (see [template-assets.md](template-assets.md)).

### Locale-specific images

The migration doesn't change anything in your template. On a site with
more than one locale, authors who need a French version of a hero with
text baked in open the asset's detail pane and use **+ Add fr
version**. The resolver swaps in the French bytes when French content
is rendered, and publish copies them to the target. Templates don't
need locale awareness.

## What you lose by NOT migrating

Sites that stay on `z.string()` URLs miss:

- **No in-place replace.** When you swap the bytes for a new image,
  you have to rename the file and update every page that linked to
  the old URL. With assets, **Replace file** keeps the name and every
  use; deleting an asset that's in use offers **Replace with…** to
  point its uses at another asset. Both change the editing target;
  published targets change at the next publish.
- **No automatic variants.** Browsers download the full-resolution
  bytes regardless of viewport. With assets, sharp generates up to
  four narrower copies at upload time and the browser picks one via
  `srcset` and `sizes`.
- **No locale-aware bytes.** A French hero with French text baked in
  needs a separate URL today. With assets, it's an override on the
  same asset.
- **No history.** Replacing bytes is permanent — no undo. With assets,
  every change is a history revision, on targets that keep history.
- **No focal point.** Cropping the same image to 16:9 vs. 1:1 puts
  the subject in the wrong place. With assets, the focal point
  travels with the asset and templates use `object-position`.
- **No reference check.** Delete an image file by hand and the pages
  using it break silently. With assets, deleting one that pages or
  fragments still use is refused (or **Replace with…** moves them to
  another asset).

## What stays the same

- **`gazetta publish`.** Asset files, including locale overrides, are
  copied to the target alongside rendered HTML, no separate step; an
  asset edit republishes the pages that use it.
- **The runtime.** Static targets pre-render pages; dynamic targets
  assemble pre-rendered fragments per request. Both serve the asset
  files.
- **Template boundaries.** Assets don't change how templates are
  organised in `templates/`.
- **`site.config.ts`.** The migration is content + schema only; no site
  config changes.

## Reverting

Roll back via git: every change in this migration is a content edit or
a template edit, both versioned. Published targets keep the migrated
pages and the copied asset files until you publish the reverted pages;
publish never removes assets from a target.

## See also

- [template-assets.md](template-assets.md) — schema helpers and resolved shapes
- [content-assets.md](content-assets.md) — author flows in the library
