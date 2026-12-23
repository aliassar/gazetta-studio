# Offline mode

How Gazetta admin handles transient connectivity loss — what authors see,
what changes for operators, and what's intentionally not in v1.

For the design model + architectural locks, see
[`.claude/rules/design-offline.md`](../.claude/rules/design-offline.md).

## What it is

The admin keeps working when the network goes away. Pages already loaded
stay viewable, and edits in progress aren't lost: saving needs the
connection, and unsaved edits are kept (across reloads too) until you
can save them. The browser fetches the SPA bundle once and serves it from
disk on subsequent visits, including cold loads while offline.

This is offline-AWARE, not offline-FIRST. Authors don't choose to "go
offline"; offline is what happens to them. There's no toggle.

## What changes for authors

### Connection state

A thin strip appears at the top of the admin when the browser reports
that it has no network:

| State | What you see | What it means |
|---|---|---|
| Online | Nothing | Saves go through normally. The absence is the state. |
| Connection unstable | Subtle "Connection unstable" with spinner | The browser reports no network; the admin is checking the server every 5 seconds. Editing keeps working. |
| Offline | Persistent "Offline" banner with "Check connection" button | Three checks failed in a row (about 10 seconds). Saving needs the connection; your unsaved edits are kept meanwhile. |

When connection returns after offline, a transient toast says "Connection
back" so you know without checking the banner.

The checks start only when the browser reports that it's offline. If
the network works but the admin's server is down or not answering, no
banner appears: saves fail (with "Cannot connect to server" in Chrome
and Edge, the browser's own network error elsewhere), and your unsaved
edits are kept.

### Save behavior

Click Save the same way regardless of connection state. The button label
doesn't change between online and offline — your mental model is
"I clicked Save; it says saved."

What happens underneath:

| Situation | Outcome |
|---|---|
| Online; save succeeds | Standard. Editor goes clean. |
| Online; save fails partway (server crashed mid-response) | Admin checks what landed; either silently confirms success or surfaces an error. No silent loss. |
| Offline; save attempted | The save fails. Your edits stay as unsaved edits, kept across reloads; save again once the connection is back. |
| Save attempted while someone else just saved the same item | "Was edited by someone else" banner with "Show what changed" + "Discard my changes" |

### "Was edited by someone else"

If the server's version of a page or fragment changed between when you
loaded it and when you tried to save (typical scenario: a colleague
edited the same item from another browser, or the file was edited
out-of-band by `git pull` or a text editor), you get a banner instead
of a silent overwrite.

Two actions:

- **Show what changed** — opens a table of the parts of the page that
  differ (Template, Route, Metadata, Content, Components), with your
  version under "Yours" and the saved one under "Theirs". A single
  value, such as the template, shows both values; a part with more
  inside, such as Components, shows its size and "(changes inside)".
  A component's changed title shows in the Components row as "N items
  (changes inside)": open the component to compare it. A changed SEO
  title shows in the Metadata row.
- **Discard my changes** — drops every unsaved edit on this page (in
  this language), including edits to other components you opened
  earlier, and reloads the server's current version.

There's deliberately no "Save anyway / Overwrite" button. If you want
your changes on top of theirs, view the diff, manually port the edits
you care about onto the new version, and save fresh. Keeps the team
from accidentally clobbering each other's work.

### Pending edits across tabs and reload

Three kinds of edits survive reload:

- **Structural** — component reorders / adds / removes. Reorder
  components on `/home`, close the tab, reopen — tree comes back
  the way you left it.
- **Field-level** — title text, content blocks, anything you type
  into the editor form. Edit a heading on `/home`, close the tab,
  reopen `/home` — the heading you typed is back, dirty, waiting
  to save.
- **SEO settings** — a page's title, description, OG image, canonical
  URL and "Hide from search engines". Change `/home`'s SEO title,
  close the tab, reopen `/home` — the new title is back, waiting to
  save. It comes back on its own page, in the language you edited it
  in; other pages have nothing to save.

All three work across multiple pages. If a reload or a closed tab
left unsaved edits on `home` and on `about`, both come back when you
open those pages. The saved baseline is fetched fresh from the
server; your dirty edits overlay on top.

Each unsaved edit remembers the version of the page it was made on.
If someone else saved that page while your tab was closed, Save shows
the usual "edited by someone else" banner instead of saving over their
version, as it would have if the tab had stayed open. If nobody did,
Save works as usual. Edits kept by an older version of the admin,
which didn't record the version, save over the current one.

Leaving a page, switching language or switching target with unsaved
edits asks Save / Don't Save / Cancel, also when you get there with the
browser's Back or Forward button. **Save** saves them, **Don't
Save** discards them, and **Cancel** keeps you where you are.

Edits left behind by a reload or a closed tab belong to the page,
language and target they were made on, and stay there until you open
it.

Two tabs keep their stored drafts per component (moves and SEO
settings: per page and language). If both tabs edit the
same component, the last change replaces the other tab's stored draft, and
saving or discarding it in one tab deletes the stored draft, though the
other tab keeps showing its edit until it reloads. Keep each page open
in one tab at a time.

### Shared computers

When the admin sits behind an auth proxy (Cloudflare Access,
oauth2-proxy and the other trust modes in [auth.md](auth.md)), unsaved
edits belong to the person who made them. When someone else signs in
on the same browser, the admin deletes the previous person's unsaved
edits — it doesn't keep them for later, because anything left in the
browser can be read by whoever uses it next.

Two limits to know:

- **Opening the admin offline** can't ask the server who you are, so it
  shows the unsaved edits of whoever last used the admin online in this
  browser. This applies only when the browser itself is offline: if it's
  online but the server doesn't answer within 3 seconds or answers with a
  server error, the admin shows
  no earlier unsaved edits and keeps them as they are. It keeps asking the
  server, and once it answers, edits you make meanwhile are kept under
  your name. Until then, reloading the page loses them; your earlier
  unsaved edits come back on the next load. The site tree from your last
  visit isn't shown either: it fills in once the server answers.
- **If the admin can't tell who you are** (your sign-in expired and the
  proxy answers with its login page), it shows no unsaved edits and
  keeps them as they are. Sign in again and reload.

### "Check connection"

When the admin says it's offline, but you know the network is actually
back (you just reconnected to Wi-Fi, or the VPN came up), click "Check
connection" on the offline banner. The admin asks the server right away
rather than waiting for the next scheduled check. It sends nothing:
once the banner goes away, save your edits.

If the network really is down, the check just fails again and the
banner stays.

### Opening the admin offline

Once you've used the admin online in a browser, you can open it there
offline — including a bookmarked page URL — and see the site tree as it
was last time. The lists come from the last answers the server gave,
so they may be out of date. They are kept for 7 days. The banner says
"Connection unstable" when the site tree appears and turns "Offline"
about 10 seconds later.

Opening a page in the editor offline doesn't work yet (#969).

### Storage warning

If your browser's local storage approaches its cap (around 80%), a
subtle banner appears: "Storage almost full — connect and save your
unsaved edits." Dismissing the banner suppresses it at that level;
it reappears only if usage climbs strictly above the dismissal point.

This is rare in practice. The admin's persistent storage is small
(query results + unsaved edits); the warning fires when
the whole-origin storage budget is being consumed by something else
(other apps on the same domain, browser caches accumulating).

## What v1 does NOT do

Setting expectations honestly. These items are deliberately not in v1
and have specific triggers to revisit.

### No save queue

A save made offline isn't queued: it fails, and your edits stay as
unsaved edits, kept across reloads and tab closes. Nothing is sent
later, in the background or on your next admin open; once you're back
online, open the item and save again. A save queue is on the
[roadmap](../ROADMAP.md).

### No live multi-author concurrent editing

Two authors editing the same page simultaneously can both type freely;
the second one to save sees the "Was edited by someone else" banner.
There's no live cursor / presence indicator showing "Bob is also
editing this." That kind of real-time collaboration requires a
persistent connection layer (WebSocket / SSE-with-back-channel) and
conflict-free data structures (OT or CRDT) — its own design space,
not in this v1 scope.

### Not installable as a PWA

The admin runs in a regular tab. There's no install prompt, no
home-screen icon, no standalone window mode. The service worker is
scoped to caching the SPA bundle for offline-reload reliability,
not full PWA installation.

### No push notifications

If a colleague edits content while you're not looking at the admin,
you find out the next time you open the affected page (via the
"Was edited by someone else" banner). No browser notification
("Bob saved /home").

## Operator concerns

### Browser support

The admin bundle needs modern JavaScript: Chrome or Edge 111+, Firefox
114+ or Safari 16.4+. The bundle targets Vite's default
"baseline widely available" browser set, so anything older cannot parse
it at all. `index.html` runs a small check before the bundle loads and
shows "This browser is too old for the Gazetta admin" with the minimum
versions instead of leaving a broken page.

Every browser at or above that floor ships IndexedDB and Service
Worker, so the offline features need no extra version matrix. When
IndexedDB can't be opened, the admin warns once in the console and
falls back to in-memory storage: it works for the tab session and is
lost on reload.

### HTTPS requirement

Browsers register service workers only on HTTPS or `localhost`, so
serve the admin over HTTPS in production. Without HTTPS the admin
still works, but it can't open offline.

If you're serving the admin behind a reverse proxy, terminate TLS at
the proxy (Caddy, nginx, Cloudflare) and pass through. The admin's
service worker registers at `/admin/sw.js` and scopes to `/admin/`.

### What needs to be deployed

Nothing extra. Offline mode is built into the admin SPA; the service
worker ships in the same `dist/admin/` bundle as `index.html` and the
JS/CSS chunks. `gazetta build` builds it and `gazetta admin` serves it,
with the admin API at `/admin/api`. A static host can't serve the admin
on its own, since it needs that API; `gazetta serve` serves only a
target's site.

`gazetta dev` from npm serves the built admin with its service worker.
In the Gazetta monorepo, `gazetta dev` runs the admin through Vite with
no service worker, so check offline behaviour with `gazetta build` and
`gazetta admin`.

If you're behind a CDN, make sure `sw.js` isn't aggressively cached
by an intermediary — when a new admin version ships, the SW file at
`/admin/sw.js` needs to update so users get the toast. A short
`Cache-Control` (e.g., `no-cache`, `max-age=0`) on `sw.js`
specifically is the right move. The service worker precaches only
`index.html` and the admin's own JS and CSS under `/admin/assets/`.
Files under `/admin/assets/` have content-hashed names and can be
cached forever. `index.html` and the custom editor and field bundles
(`editors/`, `fields/`, `_shared/`), which aren't precached, keep the
same names between builds and need a short `Cache-Control` too.

### Configuration

The defaults are correct. There are no required knobs. If you need to
opt out (corporate environments that block service workers, sandboxed
deployments), the admin still works — connection-state and save-conflict
detection don't depend on the SW; only the cold-load-while-offline
path does.

### Update flow

When you publish a new version of Gazetta and authors load the admin:

1. The browser fetches `/admin/sw.js`. If the content changed (it does
   on every release), the SW enters the "waiting" state.
2. Within an hour (or on next page reload), the admin detects the
   waiting SW and shows a toast: "A new version is available — Refresh."
3. The author clicks "Refresh." The SW activates and the page reloads
   with the new bundle.

Users running with one tab open all day get the toast; users who close
and reopen pick up the new version on the next load. No silent
upgrades — if an author is mid-edit, they see the toast but aren't
forced to refresh until they choose.

### Verifying it works

Quick check after deploying a new version (served by `gazetta admin`
after `gazetta build`):

```
1. Open the admin in a normal tab → admin loads.
2. DevTools → Application → Service Workers → confirm /admin/sw.js
   is registered + active.
3. DevTools → Application → Storage → confirm IndexedDB has a
   `gazetta-cache` database (query results) and a `gazetta-drafts`
   database (unsaved edits).
4. DevTools → Network → throttle to "Offline."
5. Reload the page.
6. Admin should still load (from SW cache) with the "Offline" banner
   at the top, and the site tree should show the pages.
7. Throttle back to "Online."
8. Banner replaces with brief "Connection back" toast; admin
   reconnects.
```

If step 5 shows "site can't be reached" rather than the admin loading
offline, the service worker isn't registered correctly. Check that
`/admin/sw.js` is reachable directly (HTTP 200 with a JavaScript
content type, such as `text/javascript`).

### Multi-instance deployments

If you run the admin behind a load balancer with multiple instances:

- Each browser tab talks to one instance at a time. Offline state and
  save conflicts are detected per-tab; nothing flows across instances
  in the offline path.
- IndexedDB storage is per-browser-origin, not per-instance — same
  storage regardless of which instance the tab last hit.
- Service worker registration is per-origin; load-balanced instances
  serving the same `/admin/sw.js` content (which they should, if they
  shipped the same admin build) is the standard pattern.

### Troubleshooting

**"Was edited by someone else" appears unexpectedly.**

Either someone really did edit the page (check the
[audit log](audit.md)), or the file was changed on disk
out-of-band — `git pull`, manual `sed`, an editor watching the
filesystem, etc. The admin compares the page's save version (its
`ETag`) between your read and your write; any change between those two
moments triggers the conflict.

**Banner says "Offline" but I can browse other sites.**

Once the browser has reported that it's offline, the admin checks
`GET /admin/api/health`, and any answer other than 2xx counts as a
failure. If the banner stays after the network is back, the admin's
server is unreachable or answering errors there; check the admin
process logs for the underlying cause.

**Saves fail with "Cannot connect to server" (or the browser's network
error), but there's no banner.**

The browser has a network, but the admin's server isn't answering. The
banner only follows the browser's own offline signal. Check that the
admin process is running and reachable.

**Service worker doesn't update.**

Force a refresh in DevTools → Application → Service Workers →
"Update on reload" + click "Update." If the new SW still isn't
served, the `/admin/sw.js` URL is being cached by an intermediary
(CDN, proxy). Add a short `Cache-Control` to the SW URL specifically.

**IndexedDB warning in console.**

The browser refused to open IndexedDB. The admin still works, just
without persistence — refresh loses tab-session state. Nothing to fix
on the operator side.

## Roadmap

What's deferred in v1 with documented triggers to revisit:

- **Save queue** — a save made offline goes out by itself once the
  connection returns; see "What v1 does NOT do" above.
- **Live multi-author concurrent editing** — Tier 3 strategic bet;
  needs OT/CRDT design.
- **Audit integration** — once the save queue ships, replayed save
  events should mark `metadata.replayed: true` with the
  original-attempt timestamp.

## Reference

- Design doc: [`.claude/rules/design-offline.md`](../.claude/rules/design-offline.md)
- Cache layer (read-side, server): [`docs/cache.md`](cache.md) — the L4
  cache the offline L6 cache mirrors
- Save concurrency (the etag mechanism): the `ETag` / `If-Match`
  contract is in the [admin API conventions](api.md); refer to the
  design doc for the client-side chain projection model
