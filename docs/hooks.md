# Hooks

Hooks let you run code at well-defined moments in the save / publish / upload lifecycle: auto-slugify a page on save, send a Slack message after a publish, validate an asset against an external service before upload, copy uploaded bytes to a backup bucket. Same shape whether you write the hook yourself in your project or install one as an npm package.

Hooks are **opt-in**. Sites without `admin.hooks` configured pay zero overhead.

## How it works

You write (or import) a factory function that returns a `HookContribution`. You call the factory inside `site.config.ts`'s `admin.hooks` array. The admin reads the array at boot, registers every handler, and fires them at the matching lifecycle moments.

```ts
import { defineSite, filesystemStorage } from 'gazetta'
import { autoSlugify } from './admin/hooks/auto-slugify'

export default defineSite({
  name: 'My Site',
  targets: { local: { storage: filesystemStorage({ path: './targets/local' }), editable: true } },
  admin: {
    hooks: [autoSlugify()],
  },
})
```

That's the whole pattern. Site-local code, npm packages — both produce a `HookContribution`; both wire identically.

## Lifecycle phases

Seven content / publish / upload phases ship in v1, plus ten review-lifecycle phases reserved for the review-workflow feature. Every phase has a `before*` (mutating; can cancel) and `after*` (observational) variant.

| Phase             | Fires when                                          | Mutating? |
| ----------------- | --------------------------------------------------- | --------- |
| `beforeSave`      | A page / fragment manifest is about to be written   | Yes       |
| `afterSave`       | After the manifest landed in storage                | No        |
| `afterLoad`       | After a manifest is read back (read-time enrichment)| Yes       |
| `beforePublish`   | A publish is about to start                         | Yes       |
| `afterPublish`    | After a publish completes                           | No        |
| `beforeUpload`    | An asset is about to be written (after sanitization)| Yes       |
| `afterUpload`     | After an asset and its manifest land in storage     | No        |

The upload hooks also fire when an asset's file is replaced (**Replace file**, `POST /api/v1/assets/:name/replace-file`): a `beforeUpload` hook sees the new file and can change or refuse it, and `afterUpload` sees the result. The asset keeps its name, so a rename in `beforeUpload` is ignored there.

The admin checks `admin.hooks` when it starts and refuses to start on a malformed entry, naming the contribution and the field: a phase not in this list (a misspelled `beforeSaves`), a missing `hooks` array, a `handler` that isn't a function, an empty `source`, or a factory listed without being called (`autoSlugify` instead of `autoSlugify()`). Of the review-lifecycle phases, only `beforePublishRequest` and `afterPublishRequest` fire today; registering any other review phase logs a warning that it won't run yet.

`afterPublish` fires once per destination target, after the publish routes (`POST /api/v1/publish`, `POST /api/v1/publish/stream`) write to it, and receives `{ target, itemsPublished, itemsFailed }`. `itemsPublished` lists everything the publish wrote to that target: the items you asked for plus the dependencies it added, such as the fragments a page uses and, on a static target, every page that bakes a published fragment. `itemsFailed` lists only the items that didn't reach the target, each with its reason; when the whole target fails before any item is tried, every item is listed there with the target's error. A CDN-purge hook can purge from `itemsPublished`. A target that requires publish approval gets requests instead of a publish, so `afterPublish` doesn't fire for it.

`before*` hooks return the (possibly mutated) payload. Throwing from a `before*` hook **cancels** the operation — the audit log records the cancellation, and the admin shows the hook's name and the message it threw. `after*` hooks return `void`; a failure writes an error line to the server log (see [Logging](#logging)) but never propagates to the caller.

`afterLoad` is the one `after*` hook that returns a value: the (possibly enriched) payload the admin receives when it opens a page or fragment. Its handlers chain like `before*` hooks, but a handler that throws or times out can't stop the page or fragment from opening: Gazetta logs the failure, records it in the audit log (`hook-fired` with outcome `hook-cancelled` or `timeout`), skips that handler's change and passes the payload on to the next handler.

## Writing a site-local hook

A hook is a function that returns a `HookContribution`. The contribution carries a `source` (used for audit / diagnostics) and one or more `hooks` entries:

```ts
// admin/hooks/auto-slugify.ts
import type { HookContribution } from 'gazetta'

export function autoSlugify(): HookContribution {
  return {
    source: 'site-local:auto-slugify',
    hooks: [
      {
        phase: 'beforeSave',
        handler: async (scope, payload, _ctx) => {
          if (scope.kind !== 'page') return payload
          const p = payload as { metadata?: { slug?: string; title?: string } }
          if (p.metadata?.slug) return payload
          const title = p.metadata?.title ?? ''
          return {
            ...p,
            metadata: { ...(p.metadata ?? {}), slug: slugify(title) },
          }
        },
        options: { name: 'auto-slugify' },
      },
    ],
  }
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
}
```

Wire it in:

```ts
import { defineSite } from 'gazetta'
import { autoSlugify } from './admin/hooks/auto-slugify'

export default defineSite({
  // ...
  admin: { hooks: [autoSlugify()] },
})
```

The file path is your choice — the system imports nothing automatically. `admin/hooks/` is a convention, not a requirement.

## Installing an npm-distributed hook

Same shape. The package exports a factory; you import it and invoke it:

```ts
import { defineSite } from 'gazetta'
import cdnPurge from '@example/cdn-purge'

export default defineSite({
  // ...
  admin: {
    hooks: [
      cdnPurge({
        zone: process.env.CF_ZONE!,
        apiToken: process.env.CF_TOKEN!,
      }),
    ],
  },
})
```

Plugin packages may contribute multiple handlers in one contribution — a CDN-purge plugin, for example, typically wires both `afterSave` (purge one item) and `afterPublish` (bulk-purge published items) in the same contribution so they share closure state.

## Handler context

Every handler receives a `HookContext`:

```ts
interface HookContext {
  principal: Principal              // who triggered the operation
  target: TargetName                // active target name
  requestId: string                 // correlates with audit log + logs
  now: Date                         // request timestamp (deterministic across hooks in this request)
  log: HookLogger                   // structured logger for this hook (see Logging)
  site: SiteConfig                  // read-only site config
  storage: ReadOnlyStorageProvider  // read-only storage handle
}
```

Hooks can **read** from storage but cannot **write** to it. Writes happen via the operation that fired the hook — mutate the returned payload from a `before*` hook and the operation persists it.

## Logging

`ctx.log` has `debug`, `info`, `warn` and `error`, each taking an object of fields, a message, or both:

```ts
ctx.log.info({ slug }, 'slug derived')
```

Each call writes one JSON line: `info` to stdout, `warn` and `error` to stderr (`debug` lines are dropped). Every line carries `timestamp`, `level`, `message`, your fields, the request's `requestId`, and the hook's `hookName`, `phase` and `source`, with `module` set to `hook.<source>`, so two hooks' lines can be told apart. Your fields can't replace `requestId`, `hookName`, `phase`, `source` or `module`. Don't log tokens, content or email addresses.

When an `after*` hook throws or times out, Gazetta writes one error line with `module: "hooks"`, the hook's `hookName`, `phase` and `source`, `timeout`, and the error's name and message.

## Composition

Multiple handlers for the same phase compose by **priority**:

| Band       | Reserved for                  |
| ---------- | ----------------------------- |
| 0–99       | Built-in Gazetta hooks        |
| 100–999    | Plugin-supplied hooks (default) |
| 1000+      | Site-local hooks (convention) |

Lower priority runs first. Same priority falls back to registration order (stable). Set explicit priority via `options.priority` on a `HookEntry`:

```ts
{
  phase: 'beforeSave',
  handler: ...,
  options: { name: 'auto-slugify', priority: 1000 },  // run last (after plugins)
}
```

`before*` hooks **chain**: the output of hook N is the input of hook N+1. The final output proceeds to the operation. `after*` hooks run independently — each receives the operation's result; one failing doesn't stop the others.

## Per-handler timeout

Each handler has a default 5-second timeout. Override per-entry:

```ts
options: { name: 'slow-enrichment', timeout: 30000 }   // 30 seconds
```

A `before*` timeout cancels the operation (same as a thrown error). An `after*` timeout writes an error line to the server log and the operation result still returns to the caller; for `afterLoad`, that's the payload without the timed-out handler's change.

## Audit metadata

Every hook firing records an audit event with `action: 'hook-fired'` and `outcome: 'success' | 'hook-cancelled' | 'failed-render' | 'timeout'`. Metadata includes `hookName`, `hookPhase`, `hookPriority`, `durationMs`, and `source` — see [audit.md](audit.md) for the audit log shape.

## Trust posture

Site-local hooks **are** your code; npm packages run with full Node access. Vet packages before installing. Hooks run with the triggering principal's capabilities by default — they don't gain elevated access.

## Two registrations of the same package

Want two CDN-purge instances pointing at different zones? Invoke the factory twice with different config:

```ts
admin: {
  hooks: [
    cdnPurge({ zone: 'cdn-us.example.com', apiToken: process.env.CF_TOKEN_US! }),
    cdnPurge({ zone: 'cdn-eu.example.com', apiToken: process.env.CF_TOKEN_EU! }),
  ],
}
```

Both register; both fire on every matching event. Audit records both events with the same `source`. Use distinct `options.name` (`'cdn-purge-us'`, `'cdn-purge-eu'`) to tell them apart in audit + diagnostics.

## What's deferred

- **`disable: [...]` block** — v1 disable = remove the contribution from the array. Future ergonomic.
- **Hot-reload of hook files** — v1 changes require admin restart.
- **Render-lifecycle hooks** (`beforeRender`, `afterRender`) — reserved per the rendering design pass.
- **Validation hooks** — permanently rejected (validators are pure functions; not hooks-in-disguise).
- **Fire-and-forget mode** — v1 hooks are sync-blocking with a per-handler timeout cap.
