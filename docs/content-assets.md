# Content Authoring with Assets

How to use the asset library as a content author: upload images and
audio, write alt text, set focal points, add language versions, and pick
assets in the page editor.

Assets can only be changed on an **editable** target (usually `local`);
on other targets uploads and edits are refused. They reach other
targets when you publish a page or fragment that uses them: publish
copies each asset it uses, with its language versions, and an asset
edit (new file, alt text, focal point) marks the pages that use it as
changed, so the next publish sends it.

## Opening the library

Two ways in, both showing the assets on the **active target**:

| Where | When |
|---|---|
| **`Cmd+L` / `Ctrl+L`** | Anywhere in the admin; the same keys close it |
| **Asset picker** in a page editor | A template field that takes an asset (see "Picking assets in the page editor") |

The library opens over the admin. It loads the active target's assets
each time it opens, so to see another target's assets, close it, switch
targets in the top bar, and open it again.

## Uploading

Uploads accept these file types, up to 50 MB each (operators can change
the limit per target with `targets.<name>.assets.maxBytes`):

| Kind | Types |
|---|---|
| Images | `image/jpeg`, `image/png`, `image/gif`, `image/svg+xml` |
| Audio | `audio/mpeg`, `audio/wav`, `audio/x-wav`, `audio/flac`, `audio/x-flac`, `audio/ogg`, `audio/opus`, `audio/aac`, `audio/mp4`, `audio/x-m4a` |

Other files (PDF and other documents, video, WebP, fonts) are refused.

Drag files into the upload zone, or click it to pick JPEG and PNG
files: the file picker offers only those two, so SVG, GIF and audio
files upload by drag and drop only.

JPEG, PNG and still GIF uploads get smaller versions (400, 800, 1200
and 1600 pixels wide, up to the image's own width) in the same format,
made during the upload; if they can't be made, the upload fails.
Animated GIFs and SVGs don't: an animated GIF would lose its animation,
and an SVG scales on its own. SVGs are sanitized before storage (script
tags, event handlers, external `href`s, CSS that loads from another
site, and oversized embedded base64 are all stripped or rejected).

The asset's name comes from the file name: lowercased, with any other
characters turned into `-` (`Hero Image.jpg` becomes `hero-image`). You
can't choose it in the upload zone, and the admin has no rename yet, so
rename files before uploading them.

On a target that keeps history, each upload records one **history revision**. History's
**Restore** returns the whole target to that revision, undoing every
later change on it, page edits included; there's no undo for one upload
on its own.

### Alt text at upload (optional)

When an image upload finishes, the row in the upload list shows an
inline alt-text input:

```
hero.jpg                              Done
[ Describe the image ........ ] ☐ Decorative
```

Three behaviors:
- **Type alt + tab away** → meaningful alt saved
- **Check "Decorative"** → alt set to `""` (screen readers skip it)
- **Skip / close library** → alt stays `null`; the library card shows
  an amber "ALT" badge so you can fix it later

Alt is non-blocking at upload — fill it now, or later in the detail
pane. Giving one page its own alt for an asset isn't available in the
admin yet.

The upload row always fills the **default language's** alt, even while
another language is active: the field is then labelled with the default
language ("Alt text (English)"). Add other languages' alt in the detail
pane (see "Editing alt").

If AI alt text is set up for the target (see "AI alt text"
below), the input pre-fills with a model-generated description after
upload. Type into the input to override; the in-flight suggestion
aborts when you start typing.

Uploading a file under the name of an existing asset replaces that
asset's file, without asking, when the default language is active. The
asset keeps its alt text and focal point, unless you type one in the
upload row or AI alt text suggests one.

### Same name in another language

If another language is active and you drag a file whose name matches
an existing asset, the admin asks:

| Choice | What happens |
|---|---|
| **Replace default bytes** | The new bytes become the canonical asset. Every locale that doesn't have its own override now uses these. |
| **Add {locale} bytes override** *(recommended)* | The default stays. The new bytes are used only when this locale is active. |
| **Cancel** | Abort. |

The "Add override" branch creates a new manifest variant
(`hero.asset.fr.json`) and stores the bytes under
`hero-{hash}.fr.jpg`. When a different locale is active, the resolver
falls back through `(active locale, active theme) → (active locale,
default theme) → (default locale, …)` so French pages get the French
bytes and English pages get the default.

When an animated image gets a language version, that version gets its
own first-frame poster (`hero-{hash}.fr-poster.png`) and no smaller
versions, like an animated upload. Removing the override removes its
poster too.

A language version has to match the default: an animated image takes
animated versions and a still image takes stills. Anything else is
refused; use a separate asset for it.

## The detail pane

Click a card. The right pane shows:

```
[thumbnail]
hero
─────────────────
Kind         embedded
Type         image/jpeg
Size         245 KB
Dimensions   1920 × 1080
Alt          [ Mountain sunset ] ☐ Decorative
Focal point  [ ⊕ ]                  50% × 30%   Reset
             ▢ ▢ ▢ ▢                            (1:1, 16:9, 4:5, 9:16 previews)
Uploaded     2026-04-22 14:23
─────────────────
LOCALE BYTES
[Default]    en    245 KB · 1920×1080
[fr]         override                       Remove override
+ Add ar version
─────────────────
[ Replace file ]                    [ Delete ]
```

The thumbnail and the focal-point editor show for JPEG and PNG images
only; SVG and GIF assets have neither.

### Editing alt

Inline three-state input + "Decorative" checkbox. Commits on blur.

The detail pane edits alt in the **active language**. With the default
language active, it edits the asset's alt as described above. With
another language active, say French, the field is labelled
"Alt text (French)" and edits French alt only:

- **No French alt yet** — the field shows the default alt greyed with
  "Using English": French pages use the English alt. Click
  **Copy English to edit** to start from it, or check "Decorative".
- **Its own French alt** — edit it like the default one; **Clear French
  alt (use English)** removes it, and French falls back to English again.

French alt is stored in the French version of the asset
(`hero.asset.fr.json`), next to any French file you uploaded. Adding or
removing a language's file keeps that language's alt.

Site health follows alt edits. When you clear or set an asset's
default alt, the pages and fragments that show it in a field that
requires alt, in every language, gain or lose their missing-alt issue
without a save of their own. (That check reads the default alt only, so
a French alt doesn't clear it.) Replacing, renaming or deleting an asset, and adding or
removing a language's file, re-check them the same way.

When AI alt text is set up for the active target, a `✨ Suggest`
button appears below the alt editor. See "AI alt text" below.

### AI alt text (optional)

When an operator has set up an AI provider for the target (see
[AI alt text](ai-alt-text.md)), the admin suggests alt text:

- **At upload time** (unless the operator turned it off for the
  target): every new image uploaded to the default asset gets a
  suggestion in the background, not a file uploaded as a language
  version. The suggestion fills the alt input and is saved right away;
  the hint `✨ AI suggested — edit or accept` appears. Type into the
  input before it arrives and it's dropped; edit it afterwards to
  change the saved alt.
- **On demand**: the detail pane's `✨ Suggest` button describes the
  image and saves the result as its alt. Useful for assets uploaded
  before AI was set up.

Which images can be described depends on the provider: Anthropic and
OpenAI describe JPEG, PNG and GIF, Ollama JPEG and PNG. SVG images are
never described, and `✨ Suggest` then leaves the alt unchanged.

Languages: the detail pane's `✨ Suggest` writes alt in the language
picked in the locale picker and saves it as that language's alt; with
the default language picked, it asks for English, whatever the site's
default language is. Upload-time
suggestions fill the default alt, in the default language.

When the model declines (some images trigger provider safety filters),
the alt stays as it was. In the detail pane the reason shows as
`✨ AI declined: <reason>`. Uploads always succeed regardless.

### Setting a focal point

Click anywhere on the focal-point preview. The marker locks in;
drag to fine-tune. The four aspect-ratio thumbnails (1:1, 16:9,
4:5, 9:16) update live so you can see what the crop will look like
in different contexts.

`Reset` returns to the default (no preference set; templates render
at center). The x/y badge shows the current focal as a percentage.

### Locale bytes section

Always visible when the site has more than one locale. Shows:
- **Default** row (always present, shows the canonical bytes)
- One row per existing locale-bytes override
- `+ Add {locale} version` button for every site-supported locale
  that doesn't have an override

Click `+ Add fr version` → file picker → upload. The new bytes are
used for French content; English content keeps using the default. The
file picker offers JPEG and PNG only.

`Remove override` deletes one locale-bytes variant; that locale falls
back to the default bytes after removal. Its alt text, if it has one,
stays.

### Library card coverage badge

Each card in the grid shows a chip strip:

```
en (default — primary color)
fr (override — blue)
ar (fallback — dashed border)
```

At a glance: which locales have their own bytes, which fall back to
default, and where the missing-alt nag (separate amber "ALT" pill on
the thumbnail) needs attention.

## Replace, rename, delete

### Replace file

**Replace file** in the detail pane puts a new file into the same
asset: same name, new file. The asset keeps its alt text, focal point,
tags, language and theme versions, and every page and fragment that
uses it, which shows the new file from then on. No page changes.

The new file has to be the same kind: an image replaces an image (a
JPEG with a PNG is fine), but choosing an audio file for an image is
refused ("This file is audio; hero is an image. Choose an image.") and
nothing changes.

If the asset has language or theme versions with their own file, the
new file has to match them: an animated image is refused when a version
is a still image, and the other way round. Remove those versions first,
or upload the new file as a separate asset.

When it's done, the pane shows the new image with its alt text and
focal point, and asks you to check they still fit: **Edit alt**,
**Edit focal point**, and **Suggest** when AI alt text is set up. If
some pages give the image their own alt text, it says how many, since
those aren't changed. **Dismiss** closes the note; nothing about it is
kept.

The replace is recorded in history, so undo brings the old file back. Pages that use the asset show as changed in the publish list, so
the next publish sends the new file to the target.

### Replace with another asset

To swap one asset for another everywhere it's used, click **Delete**
on an asset that's still in use, then **Replace with…** in the
"Cannot delete asset" dialog, and pick the replacement. The admin
points every reference (in pages, fragments and every language
version) at the new asset, then deletes the old one, in one history
revision. An asset nothing uses has no Replace with…: it's simply
deleted.

The replacement has to be the same kind: an image for an image (a JPEG
for a PNG is fine), audio for audio.

### Rename

Renaming an asset isn't available in the admin or the CLI yet. Name
files before uploading them.

### Delete

| State | Behavior |
|---|---|
| 0 references | Confirm + delete |
| 1+ references | Blocked. The delete dialog lists each page and fragment that uses the asset (as text, not links); remove the asset from them first, or pick a replacement with **Replace with…** |

When an asset has language versions, deleting the asset removes them
too: files, smaller versions and language manifests, in one history
revision.

The delete dialog says "This cannot be undone", but on a target that
keeps history, **Restore** in the History panel brings a deleted asset
back (manifest, file and smaller versions) if it was uploaded after the
target started keeping history. Restore returns the whole target to
that point, as described under "Per-asset history".

References to an asset are found only in asset fields. A link or image
written inside a rich-text or Markdown field isn't tracked, so deleting
an asset doesn't see it.

## Picking assets in the page editor

When a template field takes an asset (`embeddedAsset()`), the page
editor shows an asset-picker button. Clicking it opens the library
with the field's `accept` filter applied, so only compatible assets
are shown; a field without `accept` shows every asset.

**Select** picks the asset; the admin doesn't set a page's own alt text
or focal point. Not available yet:

- giving one page its own alt text or focal point for an asset (a
  "this use" step in the picker);
- `downloadable()` and `fontAsset()` fields: documents and fonts can't
  be uploaded, so those fields have nothing to pick.

## Per-asset history

Every asset operation (upload, replace, delete, alt edit, focal edit,
language version) records a history revision on the active target, if
it keeps history.
Open the History panel from the top-bar target menu and **Restore** a
revision: it returns the whole target to that point, undoing every
later change on it, page edits included. There's no undo of one change
on its own.

History is per-target — undo on a non-default target (e.g. staging)
doesn't affect production.

## Locale and theme model recap

Two override dimensions:

| Dimension | Drives | Examples |
|---|---|---|
| **Locale** | Language-specific bytes | French version of a hero with text baked in |
| **Theme** | Presentation-specific bytes | Dark-mode logo |

Either can be overridden, both, or neither. The resolver picks at
render time using the **locale-priority fallback chain**: when
serving `(fr, dark)` and a French dark variant doesn't exist, try
French light; only fall through to default-locale variants when no
French variant exists at all.

The asset library manages language versions only. Theme versions
aren't used by any page yet: no render passes a theme, so an asset's
theme versions are stored but never shown.

## From the command line

`gazetta assets list` lists a target's assets, `gazetta assets info
<name>` shows one asset's details, and `gazetta assets reindex`
rebuilds the index of which pages use which assets. See
[Command line](cli.md).

## See also

- [AI alt text](ai-alt-text.md) — setting up AI alt text (for operators)
- [template-assets.md](template-assets.md) — for template developers
- Design notes, describing intent and features not built yet:
  [`design-media.md`](../.claude/rules/design-media.md),
  [`design-ai.md`](../.claude/rules/design-ai.md)
