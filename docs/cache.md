# Admin cache

How Gazetta caches admin reads — what the default does, when to swap
providers, and how to monitor cache health.

This is the site-level `cache:` setting. The target-level and
page-level `cache: { browser, edge, purge }` is a different setting
with the same name: it sets CDN and browser headers for published pages
(see [`cache`](targets.md#cache) in the targets reference).

For the design model and `AdminCache` interface contract, see
[`.claude/rules/design-cache.md`](../.claude/rules/design-cache.md).

## What's cached

The admin keeps four kinds of entries in its cache:

| Entry | Cache key | Removed when |
|---|---|---|
| `GET /api/v1/pages` summary | `pages:summary:target:<target>` | see the table below |
| `GET /api/v1/fragments` summary | `fragments:summary:target:<target>` | see the table below |
| Background scanner results for one page or fragment | `validation:<kind>:<item>:<hash>`, with `:routes:<fingerprint>` added for validators that read the site's routes | never invalidated; the LRU evicts it |
| A page rendered for the scanner and the publish audit | `render-for-analysis:page:<name>:<locale>:<theme>:<hash>` | never invalidated; the LRU evicts it |

The last two are keyed by a hash of what they were built from (for a
rendered page, its content and the templates, fragments and assets it
uses), so an edit makes a new key instead of invalidating the old one. They count toward `size`,
`maxEntries` and `maxBytes` like the summaries.

The summaries are cleared when the admin itself writes to that target:

| Operation | Clears page summaries | Clears fragment summaries |
|---|---|---|
| Save a page | yes | no |
| Save a fragment | yes | yes |
| Create a page | yes | no |
| Create a fragment | yes | yes |
| Archive, restore, delete (purge) or change the alias of a page | yes | no |
| Archive, restore, delete (purge) or change the alias of a fragment | yes | yes |
| Rename a page | yes | no |
| Rename a fragment | yes | yes |
| Create a redirect for a page | yes | no |
| Create a redirect for a fragment | yes | yes |
| Undo or roll back history on the editing target | yes | yes |
| Publish from the admin into a target (that target's summaries) | yes | yes |
| In `gazetta dev`, any `.json` or `.yaml` file changing in the site folder outside `.gazetta/` (every target's summaries) | yes | yes |
| In `gazetta dev`, `site.config.ts` (or `.js`, `.mjs`) changing (every target's summaries) | yes | yes |

Detail endpoints (`GET /api/v1/pages/:name`, `GET /api/v1/fragments/:name`)
read from disk per request — caching them adds invalidation surface
without much speedup.

### Writes from other processes

Only `gazetta dev` watches the site folder. When `gazetta admin` is
running and something else changes a target (a `gazetta publish` from
CI or another terminal, a `git pull`, a file edited by hand), the
admin's page and fragment lists for that target stay as they were until
the admin restarts, one of the admin's writes above clears that list,
or the cache evicts the entry.

## Default: `memoryCache()`

If you don't declare a cache, Gazetta uses an in-process memory cache
with these defaults:

| Knob | Default | Tunable via |
|---|---|---|
| Max entries | 10,000 | `memoryCache({ maxEntries: N })` |
| Approximate max bytes | 50 MB | `memoryCache({ maxBytes: N })` |
| Eviction | LRU on overflow | not tunable |
| TTL | none (LRU-only) | `set(..., { ttl })` accepted but ignored in v1 |

Without a `cache:` setting, each target the admin reads gets its own
cache, so these limits apply per target, not per process. With a
`cache:` setting, every target shares that one instance and its limits.

`maxEntries: 0` turns the cache off for all four kinds of entries.

This is the right choice when one process runs the admin (`gazetta dev`,
`gazetta admin`, a single-container host). Keys live in RAM; nothing to
install.

```ts
// site.config.ts
import { defineSite, memoryCache } from 'gazetta'

export default defineSite({
  // Optional — `memoryCache()` is the implicit default.
  cache: memoryCache({ maxEntries: 5000 }),
  // ... rest of config
})
```

A project can set a shared default in `gazetta.config.ts` instead:
every site without its own `cache:` inherits `defaults.cache` (a
site-level `cache:` always wins). Each process re-evaluates
`gazetta.config.ts` and gets its own instance.

```ts
// gazetta.config.ts
import { defineGazetta, memoryCache } from 'gazetta'

export default defineGazetta({
  defaults: {
    cache: memoryCache({ maxEntries: 5000 }),
  },
})
```

## Multi-instance deployments

Most v1 deployments run one admin instance: `gazetta admin` on one VPS,
one Cloud Run revision with max-instances=1, one container. Even then,
writes from other processes aren't seen (see "Writes from other
processes" above).

With several instances, each has its own cache. Sticky sessions
(Kubernetes `sessionAffinity: ClientIP`, or Cloud Run session affinity,
which [is off by default and best effort](https://docs.cloud.google.com/run/docs/configuring/session-affinity))
keep one author on one instance, so that author sees their own saves.
They don't help a team: a second author pinned to another instance
still sees that instance's old lists after the first author saves.

### Without sticky sessions

A round-robin load balancer in front of N admin instances creates a
correctness gap. Concretely:

1. Author saves a page. Request lands on instance A.
2. A invalidates its own cache and broadcasts the invalidation
   to browsers connected to A via SSE (see "Subscribing to
   invalidations" below).
3. Author refreshes. Request lands on instance B.
4. B's cache still holds the stale page summary. B serves stale.
5. The stale entry stays until B's LRU evicts it (capacity pressure)
   or B restarts. At admin write volumes nothing is evicted, so in
   practice it stays until that instance restarts.

The in-process `memoryCache()` has no server-to-server coordination:
invalidations on A don't reach B's cache. Mitigations, ranked by what
operators typically do:

| Mitigation | Tradeoff |
|---|---|
| **Run a single instance** | Simplest. Works at the documented operating envelope (~5000 pages). |
| **Configure sticky sessions** | Each author sees their own saves; other authors on other instances still see old lists. |
| **Disable the cache** | Pass `cache: memoryCache({ maxEntries: 0 })` to bypass — every read recomputes from disk. Correct, slower. Last resort. |

A shared backing provider (RedisCache) is reserved for v2. The
`AdminCache.subscribe()` contract is already shaped for it — Redis
pub/sub fans out invalidations across instances; consumers don't
change. It ships when concrete operator demand surfaces.

## Per-site key isolation

Every cache instance is wrapped per-site — keys transparently get a
`site:{name}:` prefix before reaching the underlying provider. Two
sites sharing a backing service (future Redis cluster) don't collide
on their page summaries.

You don't write the prefix yourself; the wrapping happens at admin
boot. Plugin authors writing custom providers see only the wrapped
keys.

## Monitoring

The admin is mounted at `/admin` by `gazetta dev` and `gazetta admin`,
so its API routes start with `/admin/api/v1`. Both monitoring routes
need the `configure:site` capability. Of the built-in roles only `admin`
has it; a custom role can be granted it (see [auth](auth.md)).

### On-demand snapshot

```
GET /admin/api/v1/system/cache/stats
```

Returns the current cache stats for the resolved source. Honors
`?target=...` like every other admin route. Without a `cache:`
setting, each target has its own cache and its own stats; with one,
every target reports the same shared instance.

```json
{
  "hits": 142,
  "misses": 17,
  "size": 8,
  "instance": "pod-abc-123",
  "evictions": 0,
  "bytesApproximate": 1834,
  "lastInvalidation": {
    "prefix": "pages:",
    "at": "2026-05-06T11:42:00.000Z",
    "source": "local"
  }
}
```

`hits` / `misses` / `size` are guaranteed by the contract. Optional
fields (including `instance`) surface when the underlying provider
tracks them.

`lastInvalidation.prefix` is the consumer-facing prefix (`pages:`),
matching the invalidation stream. Only `invalidatePrefix` updates the
field; single-key `invalidate(key)` calls don't.

The `instance` field is critical in multi-instance deployments: with
a round-robin load balancer, two consecutive `curl` calls to this
endpoint may hit different pods and return different counter values.
Read `instance` to know which pod answered.

### Periodic structured log

The admin process emits a structured log entry every 5 minutes:

```json
{
  "timestamp": "2026-05-06T11:45:00.000Z",
  "level": "info",
  "module": "cache.stats",
  "instance": "pod-abc-123",
  "message": "cache stats",
  "stats": { "hits": 142, "misses": 17, "size": 8, "instance": "pod-abc-123", ... }
}
```

The numbers are the editing target's cache, the one the admin routes
use when a request names no `?target=`; they match
`/admin/api/v1/system/cache/stats` without a target. Without a `cache:`
setting, other targets have their own caches, which the log doesn't
cover; poll the endpoint with `?target=<name>` for those. With a
`cache:` setting, every target shares the instance the log reports.

`instance` is hoisted to a top-level field so log aggregators can
filter on `module:cache.* AND instance:pod-abc-123` to see one pod's
behavior in isolation.

Pipe stdout to your log aggregator (Datadog, Loki, journalctl) and
filter on `module:cache.stats`. The cadence isn't tunable; operators
who need closer monitoring poll `/admin/api/v1/system/cache/stats`
directly.

`gazetta dev` and `gazetta admin` always emit this log; no flag or
config turns it off. Code that embeds the admin API from
`gazetta/admin-api` can pass `disableCacheStatsLogger: true` to
`createAdminApp()`; the stats endpoint still works.

## Subscribing to invalidations

The admin server exposes a Server-Sent Events stream of cache
invalidations:

```
GET /admin/api/v1/system/cache/invalidations
```

The stream sends one `event: ready` frame on connection, then one
`event: invalidation` frame per cache invalidation thereafter.
Browsers subscribe via `EventSource`; the canonical consumer is the
browser-side L6 cache (when offline mode ships) which uses these
events to invalidate its own IndexedDB-backed entries.

Frame shape:

```
event: invalidation
data: {"prefix":"pages:","source":{"instance":"pod-abc-123","timestamp":"2026-05-06T11:42:00.000Z"}}
```

`prefix` is consumer-facing (the form passed to `cache.invalidatePrefix`,
not the internal storage form). `source.instance` identifies which
admin pod fired the event.

### Scope: server-to-browser only in v1

The stream covers invalidations on whichever instance the browser is
connected to. The in-process `memoryCache()` has no server-to-server
fan-out: invalidations on instance A don't reach browsers connected to
instance B. See "Without sticky sessions" above.

When `RedisCache` (or any shared-backing provider) ships, its
`subscribe()` delivers cross-instance events via Redis pub/sub. The
SSE endpoint doesn't change; the provider handles fan-out.

### Reconnect: clients must reset their cache

The stream doesn't emit event IDs. If a client's connection drops
and reconnects, the server has no way to replay missed events — the
client must treat reconnect as "I may have missed any invalidation
that happened during the gap" and reset its own cache state.

Per [`design-offline.md`](../.claude/rules/design-offline.md)'s
reconnect strategy: full local cache reset on reconnect. Cache
divergence during disconnected windows is hard to detect surgically;
full reset is the simplest correctness mechanism.

## Plugin-contributed providers

Per [`design-cache.md`](../.claude/rules/design-cache.md) plugin-promotion
rules, providers like Redis and Azure Cache will ship in-tree when
3+ operators ask. Until then, plugin authors export a factory that
returns an `AdminCache`:

```ts
// In @example/redis-cache
import type { AdminCache } from 'gazetta'

export function redisCache(opts: { url: string }): AdminCache {
  // ... build a provider satisfying AdminCache
}
```

Operators import and invoke directly:

```ts
import { defineSite } from 'gazetta'
import { redisCache } from '@example/redis-cache'

export default defineSite({
  cache: redisCache({ url: process.env.REDIS_URL! }),
})
```

Two things a provider must get right:

- **`subscribe` handlers are called synchronously.** The cache calls
  `handler(event)` without awaiting it, so a handler that returns a
  promise has its rejections go unhandled. Handlers that need async
  work should queue it synchronously and process it elsewhere.
- **Stats are shared.** Each site wraps the provider with its own key
  prefix, but `stats()` reports the underlying provider's numbers, so
  sites sharing one provider see the same counts.

### Validating a custom provider

Plugin authors run the contract test helper to confirm baseline LSP
correctness. `gazetta/testing` imports `vitest`, which `gazetta` doesn't
install for you:

```bash
npm install --save-dev vitest
```

```ts
// In your provider's test suite
import { describe } from 'vitest'
import { adminCacheContractTests } from 'gazetta/testing'
import { redisCache } from '../src'

describe('redisCache satisfies the AdminCache contract', () => {
  adminCacheContractTests(
    () => redisCache({ url: 'redis://localhost:6379/15' }),
    {
      supportsTtl: true,
      supportsCrossInstanceSubscribe: true,
      supportsTransportFailureSimulation: true,
    },
  )
})
```

The capability flags turn on optional test blocks. Providers that
don't honor TTL leave `supportsTtl` false; the suite skips the TTL
test cleanly. The fail-open block (`supportsTransportFailureSimulation`)
only checks that `get` doesn't reject under the failure your factory
injects; it doesn't check that `get` returns `null`, so test that in
your own suite.

## Cached values must be JSON-serializable

The `AdminCache` contract requires JSON-serializable values — no
functions, no Symbols, no top-level Maps or Sets. This holds across
all providers (in-process and shared) so that future browser-side
caches (`IndexedDBCache`, etc.) can persist the same entries from the
same consumer code.

If you're caching something that isn't naturally serializable, do the
serialization in the consumer.
