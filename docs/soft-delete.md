# Soft delete (archive, alias, rename, restore, purge)

Pages and fragments transition to an **archived** state instead of being hard-deleted. Archived items optionally carry an **alias** (`aliasOf`) that resolves references at render time and emits a `301` redirect from the old URL. **Rename** composes archive + create-with-alias atomically. Archived items can be **restored** (back to live) or **purged** (permanent delete).

Soft delete is **on by default**. Zero config: deleting from the admin UI archives instead of permanently removing; the existing `DELETE /api/v1/pages/:name` route now archives unless called with `?permanent=true`.

## At-a-glance

| Operation        | What happens                                                               | Recoverable?         |
| ---------------- | -------------------------------------------------------------------------- | -------------------- |
| **Archive**      | Manifest gets `archived: true`; old URL redirects (301) when `aliasOf` set | Yes, via Restore     |
| **Archive (no alias)** | Same, but old URL emits `410 Gone` where Gazetta answers the request | Yes, via Restore     |
| **Rename**       | Old name archived with `aliasOf: <new>`; new name created live              | Yes, restore the old |
| **Restore**      | Strips archive fields; item is live again at its old name                  | n/a                  |
| **Purge**        | Permanently deletes the manifest. Blocked when refs exist.                 | No (use with care)   |
| **Force purge**  | `?force=true` (needs `delete:pages`, admins by default); bypasses the check | No; aliases dangle   |

## Why archive, not hard-delete?

Hard-delete creates broken links: every page that referenced `@old-fragment` 500s on next render; every external link to `/old-page` 404s. Archive solves both:

1. **Renderer follows aliases** — `@oldname` transparently resolves as `@newname` when `oldname` is archived with `aliasOf: newname`.
2. **Worker emits 301** — visitors hitting `/oldname` are redirected to `deriveRoute('newname')`. Search engines update their index automatically.
3. **Pure soft-delete (no alias) emits 410** — wherever Gazetta answers the request (a worker, `gazetta serve`). Google treats 404 and 410 alike and drops the URL from its index either way.

The mechanism is **content-addressed** at the manifest level: the `archived` field on the manifest IS the source of truth. Workers and `gazetta serve` read `pages/{name}/index.html` at request time and parse its first 200 bytes; an HTML comment marker (`<!-- gazetta:archived alias=X -->` or `<!-- gazetta:archived gone -->`) drives the response. No publish-time aggregate manifests; per-edge granularity scales to 5,000+ pages.

## Manifest fields

Archive state lives on the manifest as additive optional fields:

```jsonc
{
  "template": "page-default",
  "content": { "title": "Old landing page" },

  // Archive fields (all optional; absent = live)
  "archived": true,
  "archivedAt": "2026-05-09T14:30:00Z",
  "archivedBy": "alice@example.com",
  "aliasOf": "welcome"
}
```

`archivedBy` is a snapshot at archive time — it doesn't auto-update if the user's role changes. Changes made with `gazetta archive` record `"unknown"`. `archived: false` is treated identically to `archived` absent.

## Operations

`DELETE /api/v1/pages/:name` archives; purge (`DELETE …/purge`, or `DELETE /api/v1/pages/:name?permanent=true`) deletes permanently.

| Operation | Capability |
|---|---|
| Archive (`POST …/archive`) | `archive:pages` / `archive:fragments` (held by anyone with `delete:pages` / `delete:fragments`) |
| Archive (`DELETE` without `?permanent`) | `delete:pages` / `delete:fragments` |
| Restore (`POST …/unarchive`) | `edit:pages` / `edit:fragments` |
| Change an alias (`PATCH …/alias`) | `edit:pages` / `edit:fragments` |
| Purge (`DELETE …/purge`, `DELETE …?permanent=true`) | `delete:pages` / `delete:fragments` |
| Rename | `edit:pages` / `edit:fragments`; with `keepAlias: false` also `archive:pages` / `archive:fragments` |

Names with slashes are URL-encoded in these API paths, since each route matches one path segment: `POST /api/v1/pages/blog%2Fpost-1/archive`.

### Archive

From the admin UI: select the page → **Archive** in the page's SEO panel. The modal asks for an optional `aliasOf` target — pick a live page to redirect to, or leave it empty for pure soft-delete. The site tree's trash button archives a page or fragment without an alias; to give a fragment an alias, use **Edit alias** on its archive banner afterwards.

From the API:

```
POST /api/v1/pages/:name/archive
Content-Type: application/json

{ "aliasOf": "welcome" }   // optional
```

Returns `200 { ok: true, name, archivedAt, aliasOf? }`.

`aliasOf` is a page or fragment name: no spaces, no leading `/`, no `\`, `?`, `#`, `<` or `>`, and no empty, `.` or `..` parts. Anything else returns `400`, here and when editing an alias.

`aliasOf` must name a live page (or fragment, for a fragment) other than the item itself. A name that doesn't exist, is archived, or is of the other kind returns `409 ALIAS_TARGET_NOT_FOUND` and changes nothing, here, when editing an alias (`PATCH /api/{pages,fragments}/:name/alias`), and when creating a redirect with `?onConflict=replace` or `moveAside`. Archiving an archived item again with a different `aliasOf` changes its alias, as **Edit alias** does.

**Refused while it's still used:** when archiving a fragment without `aliasOf` while live pages or fragments use it, the route returns `409 ARCHIVE_HAS_LIVE_REFS` with the blocking refs in the body. Resolve it by setting `aliasOf` (which keeps refs working via the alias chain) or by removing the live refs first, or bypass it with `?force=true`.

### Rename

Renaming `landing` → `welcome` is a composite operation:

1. Create `welcome` as a live page with `landing`'s content
2. Archive `landing` with `aliasOf: welcome`
3. Flatten cascade — walk archives where `aliasOf === 'landing'` and rewrite to `aliasOf: welcome` (the **flatten invariant**: aliases never form chains)

```
POST /api/v1/pages/landing/rename
Content-Type: application/json

{ "to": "welcome", "keepAlias": true }   // keepAlias defaults to true
```

`keepAlias: false` archives the old name without an alias, so it answers `410 Gone` where Gazetta serves it, instead of redirecting. Use only when no external links to the old URL exist; usually you want the redirect.

Capability: `edit:pages` (or `edit:fragments`). With `keepAlias: false` the old name is taken off the site, so the rename also needs `archive:pages` (or `archive:fragments`), and, like archiving a fragment without an alias, renaming a fragment that other items still use returns `409 ARCHIVE_HAS_LIVE_REFS`, unless `?force=true`.

Rename is available from the API and the CLI; the admin has no rename button.

| Status | When |
|---|---|
| `200 { ok, name, fromName, flattenedAliases, localeVariants }` | Renamed (or `to` equals the old name) |
| `400 BAD_REQUEST` | Invalid body, or a name the alias can't carry (a dot in the name) |
| `404 NOT_FOUND` | No page or fragment with the old name |
| `409 NAME_COLLISION` | A live item already has the new name |
| `409 ARCHIVED_NAME_CONFLICT` | An archive has the new name (rename takes no `?onConflict`; restore, purge or move it first) |
| `409 ARCHIVE_HAS_LIVE_REFS` | `keepAlias: false` on a fragment that other items still use |
| `500 RENAME_PARTIAL { completed, remaining, detail }` | A storage write failed part-way; the body lists the steps done and left. Retrying returns `409 NAME_COLLISION` once the new name exists. |

`401`, `403` (`FORBIDDEN`, `TARGET_NOT_EDITABLE`) and `415` as for every admin-API route.

The flatten cascade is what keeps long chains from accumulating. Rename A → B, then B → C, then C → D: every prior archive's `aliasOf` resolves directly to D. One redirect hop, never recursive.

### Restore

Strips the archive fields and saves. Item reappears under its old name with content unchanged from archive time.

```
POST /api/v1/pages/:name/unarchive
```

Restore **always returns to draft** — even if the item was approved when archived. Auto-restoring to `approved` would let stale content ship without re-validation.

Restoring a Manual Redirect is refused with `409 REDIRECT_RESTORE`: it has no content to restore. Delete it, or change where it points.

### Purge

Permanently delete an archived item. Purging an item that is not archived returns `409 NOT_ARCHIVED` and writes nothing, even with `?force=true`; archive it first (the explicit `DELETE /api/v1/{kind}/:name?permanent=true` route remains the way to hard-delete a live item). Blocked when:

- Other archives have `aliasOf: <target>` (alias-pointers)
- Live pages or fragments use `<target>`, when it's a fragment (pages aren't referenced by other items)

Returns `409 DELETE_BLOCKED` as `application/problem+json`, like every admin-API error, with both blockers listed:

```jsonc
{
  "type": "about:blank",
  "title": "Conflict",
  "status": 409,
  "code": "DELETE_BLOCKED",
  "aliases": [{ "kind": "fragment", "name": "old-header" }],
  "liveRefs": [{ "kind": "page", "name": "blog/post-1" }]
}
```

The admin's purge-blocked modal walks each blocker. Per row:

- **Drop alias** — strip `aliasOf` from the alias-pointer (it remains as a 410 archive)
- **Restore** — unarchive the alias-pointer (it goes back to live and its redirect is removed; not offered for a Manual Redirect, whose `aliases` entry carries `"redirect": true`)
- **Open** — navigate to the item that uses this name; remove the reference; save

After resolving, retry purge, or **Force delete** to purge anyway.

```
DELETE /api/v1/pages/:name/purge
DELETE /api/v1/pages/:name/purge?force=true   # bypasses the block
```

Force-purge audit metadata records `bypassedAliases` and `bypassedRefs` so forensics finds what broke.

## Admin UI

| Surface | Location | What it does |
|---|---|---|
| **Tree filter** | Site tree top bar | "Show archived (N)" toggle; appears only when N > 0 |
| **Archived rows** | Site tree | Greyed; alias suffix in italic; click opens read-only editor |
| **Archive banner** | Editor pane | Shown above the editor when an archived item is selected; offers Restore / Edit alias / Delete permanently |
| **Archive modal** | Triggered from a page's SEO panel, or Edit alias on the banner | Confirms archive; optional aliasOf picker; per-target capability badges (see [runtime capabilities](runtime-capabilities.md)) |
| **Delete permanently** | Triggered from the archive banner | Confirms the purge; if other items still point at the item, the purge-blocked modal takes over |
| **Purge-blocked modal** | Triggered when purge returns 409 | Lists alias-pointers + live refs with per-row actions, and **Force delete** |
| **Archived-name-conflict prompt** | Triggered when creating a page whose name has an archive | Three options: Restore (default) / Replace / Move aside |

Rename has no admin UI; use the API or `gazetta archive rename`.

When the server refuses an archive, restore or purge (for example a role without the capability), the open dialog, or the banner for Restore, shows the reason.

## Conflict on reusing an archived name

Creating new content under a name that has an archive (e.g., the user creates `pages/landing` after an old `landing` was archived) returns `409 ARCHIVED_NAME_CONFLICT`. The admin's prompt offers:

| Action | Behavior |
|---|---|
| **Restore** (default) | Unarchive the existing archive; skip creation |
| **Replace** | Permanently delete the archive (atomically); create new; alias-pointers re-targeted to the new item |
| **Move aside** | Old archive renames to `<name>-archived-<date>`; new content takes the name |
| **Cancel** | Backs out |

Programmatic clients pass `?onConflict=restore | replace | moveAside` on the create request:

```
POST /api/v1/pages?onConflict=restore
{ "name": "landing", "template": "page-default" }
```

## Manual redirect creation

Most redirects appear as a side effect of rename — the old name is archived with `aliasOf: <new>`, the new name is created live, and visitors to the old URL get a 301 to the new one. Manual Redirects let an operator skip that path and create the archived-with-alias manifest directly, without an existing page that's being renamed away from.

Use cases:

- A marketing campaign URL (`/promo`) that should redirect to the current featured product (`/products/featured`)
- A redirect for a URL that was published outside Gazetta (printed material, partner site, analytics-discovered 404) — point it at the closest live page
- A short-lived alias during a campaign before the canonical page is renamed

The mechanism is the same archived-with-`aliasOf` manifest you get from rename — same HTML marker, same `_redirects` host-glue entry, same Show-archived row in the site tree.

### From the admin UI

The SiteTree's create-affordance row gains a "+ New redirect" button alongside "+ New page" and "+ New fragment". Click it to open the **New Redirect** dialog:

1. **Kind** — toggle between Page and Fragment. Defaults to Page.
2. **Redirect from** — accepts either a URL (`/old-products`) or a name (`old-products`). Both produce a manifest at `pages/old-products/page.json` (`fragments/<name>/fragment.json` for the Fragment kind). The dialog previews the resolved route below the input so you can confirm before submitting.
3. **Redirect to** — the live page or fragment to redirect to. The input has a native autocomplete that suggests matching live items.
4. **Create redirect** — submits; the dialog closes on success and the new archive appears in the site tree under the "Show archived" toggle.

Capability gates: `edit:pages` for page redirects, `edit:fragments` for fragments. The same capability that creates and edits live content creates redirects — redirect creation adds state without destroying any.

### From the API

```
POST /api/v1/page-redirects
Content-Type: application/json

{ "from": "old-products", "to": "products/featured" }
```

Returns `201 { ok: true, from, to, kind: "page", route, targetRoute }` on success. For fragments, `route` and `targetRoute` are `/<name>`, though fragments have no route of their own.

Same shape for fragments:

```
POST /api/v1/fragment-redirects
Content-Type: application/json

{ "from": "old-header", "to": "header" }
```

The `from` field is normalized:

- Leading slashes are stripped (`/old-products` → `old-products`)
- `:param` is converted to `[param]` (Hono syntax → Gazetta dir naming)
- Then the result is checked against the wildcard reject (route patterns are out of v1)

### Conflict handling

| Situation | Server response | Resolution |
|---|---|---|
| `from` is a live page | `409 LIVE_NAME_CONFLICT` | Archive or rename the live page first, then create the redirect. **No destructive shortcut** from the create dialog. |
| `from` is already an archive | `409 ARCHIVED_NAME_CONFLICT` | Same three-option prompt as page creation: Restore (default) / Replace / Move aside. Pass `?onConflict=restore \| replace \| moveAside` from a programmatic client. |
| `to` doesn't exist as a live page/fragment | `409 ALIAS_TARGET_NOT_FOUND` | Pick a different alias target. |
| `from` is `"home"` | `400 INVALID` | The site root is reserved — use a worker-side route for root rewrites. |
| `from` contains `[param]` (after normalize) | `400 INVALID` | Wildcard from-routes are out of v1; configure the worker route directly. |

### Target capability gap

The runtime mechanism (HTML marker → 301) requires a worker-served target. The New Redirect dialog lists the targets that can't emit redirects, under "Some targets won't emit this redirect", with every gap each target has. For a plain-static target it reads, for example:

> **github-pages** (production): plain-static target has no worker and no `redirects.format` configured; archived URLs return the host's natural 404 instead of a 301 redirect, unless `gazetta serve` serves this target

The operator can still submit — the manifest is identical regardless of target capability — but visitors on those targets get the host's natural 404 instead of a 301. Until [#1152](https://github.com/gazetta-studio/gazetta-studio/issues/1152) ships, they get a blank marker page instead. Configure `redirects: { format: 'cloudflare' | 'netlify' | 'json' }` on the target (see [runtime capabilities](runtime-capabilities.md)) OR switch to a worker-served deployment.

### Audit for redirects

Each Manual Redirect creation emits `action: 'create-redirect'` with `metadata.aliasOf` set — distinct from the `rename` event that emits during a rename composition. Forensic queries can answer "which redirects were manually created vs. composed from rename" by filtering on the action enum.

## CLI

The `gazetta archive` subcommand lets you script archive operations against an editable target (a read-only one fails with `Target "staging" is not editable`). Useful for cron-based retention, bulk migrations, or CI automation.

```
gazetta archive list [--kind=page|fragment] [target] [site]
gazetta archive purge <name> [--kind=...] [--force] [target] [site]
gazetta archive restore <name> [--kind=...] [target] [site]
gazetta archive rename <oldname> <newname> [--kind=...] [--no-keep-alias] [--force] [target] [site]
```

Names are bare (`landing`, not `pages/landing`). Names with slashes (`blog/post-1`) don't work in the CLI yet. `--kind` takes `--kind=page` or `--kind=fragment`; another value is ignored. Exit code is non-zero on failure (validation, capability, blocked purge). `list` prints one line per archive, then a count; the other commands print one line per result. Cron-friendly.

Examples (the purge is illustrative; the starter has no `old-landing`):

```
$ gazetta archive rename about about-us
✓ Renamed page about →about-us (alias)

$ gazetta archive list

   gazetta  archive list

page      about                                     2026-12-24T01:02:24.492Z  →about-us

1 archived item(s).

$ gazetta archive purge old-landing
  ✗ Purge blocked: page old-landing (DELETE_BLOCKED)
  ✗   1 archive(s) alias here. Resolve via admin UI or pass --force.
```

## Capability gaps and target types

The 301-redirect mechanism requires a **worker-served** target (`type: 'esi'` or `type: 'dynamic'`, or `type: 'static'` with a Cloudflare Worker / `gazetta serve`). Plain-static targets (Cloudflare Pages without a worker, GitHub Pages, S3 static-website) can't emit 410, and emit 301 only through host rules: Cloudflare Pages and Netlify read `_redirects`; S3 website endpoints can redirect per object or through routing rules, but Gazetta doesn't set either up.

`gazetta dev` answers both itself, whatever the target's type, so you can try a redirect before you publish it.

For Cloudflare Pages and Netlify static deployments, opt into the `_redirects` host-glue file:

```ts
import { defineSite, r2Storage } from 'gazetta'

export default defineSite({
  targets: {
    'production-pages': {
      environment: 'production',
      storage: r2Storage({ /* ... */ }),
      type: 'static',
      siteUrl: 'https://example.com',
      redirects: { format: 'cloudflare' },   // or 'netlify' | 'json' | 'none'
    },
  },
})
```

The `_redirects` file is regenerated each publish from walked archived manifests.

For deployments that don't support `_redirects` (e.g., raw S3 static-website), archive operations still work — the manifest is updated and the item disappears from the live tree — but visitors hitting the old URL get the host's natural 404 instead of a 301 redirect or 410 Gone (until [#1152](https://github.com/gazetta-studio/gazetta-studio/issues/1152) ships, a blank marker page). This **capability gap** is surfaced at four points so operators see it before it bites:

1. **Boot config validate** — once the site has archived pages, a warning when a target's runtime can't serve redirects (at boot in `gazetta dev`, on the first site-loading request in `gazetta admin`; a site with nothing archived gets none)
2. **Author-time modal** — the archive modal shows per-target capability badges
3. **Background scanner** — `archive-not-supported-on-target` validator surfaces in the site-health drawer
4. **Pre-publish gate** — listed alongside other publish-time issues. The validator reports nothing there yet ([#1302](https://github.com/gazetta-studio/gazetta-studio/issues/1302))

See [runtime capabilities](runtime-capabilities.md) for the per-target matrix.

### Publishing archives

Archive is invisible to publish — the publish flow walks all manifests including archived ones, emits the HTML marker for archived pages, and republishes the rest normally. No publish-config change required.

### Targets without `redirects.format`

Plain-static targets without `redirects` configured continue to work unchanged; archive operations succeed but the host's natural 404 fires for old URLs (not 301/410); until [#1152](https://github.com/gazetta-studio/gazetta-studio/issues/1152) ships, they serve a blank marker page. Add `redirects: { format: 'cloudflare' }` (or `'netlify'`) when you want host-glue support.

## What happens on targets

Archive, restore, rename and purge change the source only. The live site keeps serving a page until its archive is published to the target; publish it for the old URL to redirect or answer 410. A purge on the source doesn't remove the page from targets that already have it, and publishing can't remove it yet ([#1094](https://github.com/gazetta-studio/gazetta-studio/issues/1094)).


## Validators

| Validator | When it runs | Severity |
|---|---|---|
| `referenced-archived-without-alias` | save-delta + background + pre-publish + cli | warn |
| `dangling-alias` (aliasOf points at a name that doesn't exist) | save-delta + background + pre-publish + cli | error |
| `circular-alias` (defensive — flatten guarantees this can't happen) | background + pre-publish + cli | error |
| `archive-not-supported-on-target` | background + pre-publish + cli | warn |
| `aliasOf-points-to-archived` | background + pre-publish + cli | warn |

At pre-publish they report nothing yet ([#1302](https://github.com/gazetta-studio/gazetta-studio/issues/1302)).

These compose with the existing validation framework — the site-health drawer shows them alongside other issues.

## Audit

Every archive operation emits structured audit events. New action values:

| Action | When |
|---|---|
| `archive` | Soft-delete; metadata records `aliasOf`, optional `priorReviewState`. Changing an alias also records `archive`, with `metadata.aliasEdited: true` and `aliasOf` or `aliasDropped: true` |
| `unarchive` | Restore from archive |
| `purge` | Permanent delete; metadata records `forced: true` + `bypassedAliases` / `bypassedRefs` when force-purged |
| `rename` | Atomic composite (archive old + create new + flatten); metadata records `fromName` + `flattenedAliases` |
| `review-withdraw` | Emitted before `archive` when archiving an item in `pending-review` state |
| `create-redirect` | A Manual Redirect created (see "Audit for redirects") |

Creating a page or fragment with `?onConflict` records `unarchive` (restore), `archive` (replace) or `rename` (move aside), with only `metadata.onConflict`; the moved-aside name isn't recorded.

Forensic queries reconstruct full history: filter by `scope.name = 'landing'` OR `metadata.fromName = 'landing'` to see everything that ever happened to that name.

## Reference

- **Design doc**: [design-soft-delete.md](https://github.com/gazetta-studio/gazetta-studio/blob/main/.claude/rules/design-soft-delete.md) — full rationale and decisions
- **Audit shape**: [audit.md](audit.md) for the broader audit log; new actions documented above
- **Runtime capabilities**: [runtime-capabilities.md](runtime-capabilities.md) for the per-target matrix
