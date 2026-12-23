# Hooks

Hooks let you run your own code when the admin saves, publishes or uploads: fill in a page's description on save, send a Slack message after a publish, check an asset against an external service before upload. The shape is the same whether you write the hook in your project or install one as an npm package.

Hooks are **opt-in**. Sites without `admin.hooks` configured pay zero overhead.

## How it works

You write (or import) a factory function that returns a `HookContribution`, and call it inside `site.config.ts`'s `admin.hooks` array. When the admin starts, it registers every handler and fires them at the matching moments.

```ts
// sites/main/site.config.ts
import { defineSite, filesystemStorage } from 'gazetta'
import { defaultDescription } from '../../admin/hooks/default-description.js'

export default defineSite({
  name: 'My Site',
  targets: { local: { storage: filesystemStorage({ path: './targets/local' }), editable: true } },
  admin: {
    hooks: [defaultDescription()],
  },
})
```

That's the whole pattern. Site-local code and npm packages both produce a `HookContribution`, and both are wired the same way.

Relative imports end in `.js` under `"moduleResolution": "NodeNext"`, which the starter's `tsconfig.json` uses; with `"Bundler"` resolution you can leave the extension out.

## Where hooks run

Hooks run only inside the admin, so only in `gazetta dev` and `gazetta admin`. `gazetta publish`, `gazetta deploy`, `gazetta serve`, `gazetta undo`, `gazetta rollback`, `gazetta archive` and the other CLI commands don't run hooks. If you publish from CI, an `afterPublish` hook won't fire there: send post-publish notifications from the CI job instead.

Within the admin, each phase fires for these actions only:

| Phase | Fires on | Doesn't fire on |
| --- | --- | --- |
| `beforeSave`, `afterSave` | Saving a page or fragment in the editor (`PUT /api/v1/pages/:name`, `PUT /api/v1/fragments/:name`), bulk saves (`POST /api/v1/saves`) and reverting an agent run | Creating, renaming, archiving, restoring from the archive, purging or deleting a page or fragment; creating a redirect; undoing or restoring from history |
| `afterLoad` | Opening one page or fragment in the editor | Page and fragment lists, the preview, publishing and rendering |
| `beforePublish`, `afterPublish` | Publish from the admin, once per destination | CLI publishes; destinations that need publish approval, where a publish request is created instead |
| `beforeUpload`, `afterUpload` | Uploading an asset in the asset library, and **Replace file** on an asset | Replacing an asset with another one, renaming an asset, and uploading a language version of an asset |

So a `beforeSave` policy, such as refusing pages without a title, is bypassed when someone creates, renames, archives or restores a page.

`afterLoad` changes only what the editor shows. The editor then saves what it shows, so the change is written to the manifest on the next Save.

## Lifecycle phases

Seven phases ship today, plus ten review phases. Of those, `beforePublishRequest` and `afterPublishRequest` fire when Publish creates a request for a destination that needs approval; the other eight are reserved for the review workflow. `before*` phases can change the payload and cancel the operation by throwing; `after*` phases observe. `afterLoad` is the exception: it has no `before*` partner, it changes what's loaded, and a handler that fails can't stop the item opening.

| Phase | Fires when | Changes the payload? | If the handler throws |
| --- | --- | --- | --- |
| `beforeSave` | A page or fragment is about to be written, after save validation | Yes | The save is cancelled: `409 HOOK_CANCELLED` |
| `afterSave` | After the manifest is written | No | The save still succeeds |
| `afterLoad` | After a page or fragment is read for the editor | Yes | The item still opens; that handler's change is skipped |
| `beforePublish` | A publish is about to start | Yes (the item list) | The whole publish is cancelled: `409 HOOK_CANCELLED` |
| `afterPublish` | After a destination's publish completes | No | The publish still succeeds |
| `beforeUpload` | An asset is about to be written, before sanitization and image processing | Yes | The upload is cancelled: `409 HOOK_CANCELLED` |
| `afterUpload` | After an asset and its manifest are written | No | The upload still succeeds |

A handler that runs past its timeout counts as a throw. Every firing, failed or not, is recorded as a `hook-fired` audit event (see [Audit metadata](#audit-metadata)), and an `after*` handler that fails also writes an error line to the server log (see [Logging](#logging)). When a hook cancels an operation, the admin shows the hook's name and the message it threw; the response body carries `hook` and `reason`.

The admin checks `admin.hooks` when it starts and refuses to start on a malformed entry, naming the contribution and the field: a phase not in this list (a misspelled `beforeSaves`), a missing `hooks` array, a `handler` that isn't a function, an empty `source`, or a factory listed without being called (`autoSlugify` instead of `autoSlugify()`). Registering a review phase that doesn't fire yet logs a warning.

`beforeSave` runs after save validation, so references a hook adds to the manifest aren't checked at save. `beforeUpload` gets the bytes before SVG sanitization, so what it returns is still sanitized. Its asset carries the MIME type the browser sent and the size of the uploaded bytes, with no dimensions. `afterUpload` gets the asset as stored: the MIME type read from the bytes, the stored size, width and height for images, and the alt text; its result adds the content hash and `path`, the stored file's location in target storage (`assets/hero-ab12cd34.png`). On **Replace file** the asset keeps its name, so a rename in `beforeUpload` is ignored there.

### Publishing to several destinations

When one publish goes to several destinations, `beforePublish` runs once per destination, in order, and each run receives the previous run's item list. The final list is published to every destination, so a handler that drops an item for one destination drops it for all of them. The pages and fragments the publish adds as dependencies (for example the pages that use a published fragment, on static destinations) are added after the hooks run, so a handler can't remove those. `afterPublish` runs once per destination with that destination's result: `itemsPublished` lists everything the publish wrote there, including those added pages and fragments, and `itemsFailed` lists only the items that didn't reach it, each with its reason. A CDN-purge hook can purge from `itemsPublished`.

## Writing a site-local hook

A hook is a function that returns a `HookContribution`. The contribution carries a `source`, recorded in the audit log, and one or more `hooks` entries. Type each handler with its phase type (`BeforeSaveHook`, `AfterPublishHook`, …) so its parameters are typed:

```ts
// admin/hooks/default-description.ts
import type { BeforeSaveHook, HookContribution } from 'gazetta'

interface PageMetadata {
  title?: string
  description?: string
}

const beforeSave: BeforeSaveHook = async (scope, payload) => {
  if (scope.kind !== 'page') return payload
  const page = payload as { metadata?: PageMetadata }
  const title = page.metadata?.title
  if (!title || page.metadata?.description) return payload
  return { ...page, metadata: { ...page.metadata, description: title } }
}

export function defaultDescription(): HookContribution {
  return {
    source: 'site-local:default-description',
    hooks: [{ phase: 'beforeSave', handler: beforeSave, options: { name: 'default-description', priority: 1000 } }],
  }
}
```

The hook gives a page without a description its title as description, which the page renders as `<meta name="description">` and the admin shows in the page's SEO fields.

The file path is your choice: nothing is imported automatically. `admin/hooks/` is a convention, not a requirement.

## Sending a message after a publish

```ts
// admin/hooks/slack-notify.ts
import type { AfterPublishHook, HookContribution } from 'gazetta'

export function slackNotify(opts: { webhookUrl: string; name?: string }): HookContribution {
  const afterPublish: AfterPublishHook = async (target, result) => {
    const failed = result.itemsFailed.length
    const text = `Published ${result.itemsPublished.length} items to ${target}${failed ? `, ${failed} failed` : ''}.`
    const res = await fetch(opts.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      // Give up before the hook's 5-second timeout.
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) throw new Error(`Slack answered ${res.status}`)
  }
  return {
    source: 'site-local:slack-notify',
    hooks: [{ phase: 'afterPublish', handler: afterPublish, options: { name: opts.name ?? 'slack-notify' } }],
  }
}
```

It fires for publishes from the admin only; see [Where hooks run](#where-hooks-run). A failed message is recorded in the audit log and the server log; the publish still succeeds.

## Installing an npm-distributed hook

An npm package works the same way: it exports a factory, and you import it and call it in `admin.hooks`, as with a site-local file. A package may contribute several handlers in one contribution, for example `afterSave` and `afterPublish` sharing state in the factory's closure.

The payload types handlers receive (`SaveResult`, `PublishItem`, `PublishHookResult`, `UploadHookAsset`, `UploadHookPayload`, `UploadHookResult`) and the context types (`HookContext`, `Principal`, `HookLogger`, `ReadOnlySiteConfig`, `ReadOnlyStorageProvider`) are exported from `gazetta`.

## Handler context

Every handler receives a `HookContext`, as `gazetta` exports it:

```ts
// hook-context.ts
import type { HookLogger, Principal, ReadOnlySiteConfig, ReadOnlyStorageProvider } from 'gazetta'

export interface HookContext {
  /** Who triggered the operation. */
  readonly principal: Principal
  /** The target being written. Unset in publish hooks, which get the destination as their first argument. */
  readonly target?: string
  /** Shared by the hooks fired for one item (a bulk save gives each item its own). Not recorded in audit events. */
  readonly requestId: string
  /** The time the operation started, shared like `requestId`. */
  readonly now: Date
  /** Structured logger for this hook; see Logging. */
  readonly log: HookLogger
  /** Only `name` is filled today, and not in publish hooks. */
  readonly site: ReadOnlySiteConfig
  /** Reads only. */
  readonly storage: ReadOnlyStorageProvider
}
```

`ctx.storage` can **read** from storage but not **write** to it. Writes happen through the operation that fired the hook: return a changed payload from a `before*` hook and the operation writes it.

## Logging

`ctx.log` has `debug`, `info`, `warn` and `error`, each taking an object of fields, a message, or both:

```ts
// admin/hooks/log-name.ts
import type { BeforeSaveHook } from 'gazetta'

export const logName: BeforeSaveHook = async (scope, payload, ctx) => {
  ctx.log.info({ name: scope.name }, 'saving')
  return payload
}
```

Each call writes one JSON line: `info` to stdout, `warn` and `error` to stderr (`debug` lines are dropped). Every line carries `timestamp`, `level`, `message`, your fields, the request's `requestId`, and the hook's `hookName`, `phase` and `source`, with `module` set to `hook.<source>`, so two hooks' lines can be told apart. Your fields can't replace `message`, `requestId`, `hookName`, `phase`, `source` or `module`; an `Error` field is written as its name and message, and a value JSON can't write is replaced with a note, so a log call never fails your hook. Don't log tokens, content or email addresses.

When an `after*` hook throws or times out, Gazetta writes one error line with `module: "hooks"`, the hook's `hookName`, `phase` and `source`, `timeout`, and the error's name and message.

## Composition

Multiple handlers for the same phase run in **priority** order: lower runs first, and the same priority keeps registration order. Every contribution defaults to priority 100, site-local or not. By convention, set a site-local hook's priority to 1000 or more (`options.priority`) so it runs after package hooks:

| Band | Convention |
| --- | --- |
| 0–99 | Built-in Gazetta hooks |
| 100–999 | Package hooks (default) |
| 1000+ | Site-local hooks |

`before*` hooks and `afterLoad` **chain**: the output of handler N is the input of handler N+1, and the final output goes to the operation. `after*` hooks run in parallel, so priority only sets the order they start in; each receives the operation's result, and one failing doesn't stop the others.

## Per-handler timeout

Each handler has a default 5-second timeout. Override it per entry with `options.timeout`, in milliseconds. A timeout counts as a throw: it cancels a `before*` operation, and an `after*` operation still succeeds; for `afterLoad`, the timed-out handler's change is skipped.

## Audit metadata

Every hook firing records an audit event with `action: 'hook-fired'`, including `afterLoad` each time a page is opened in the editor. Its `outcome` is `success`, `hook-cancelled` (the handler threw) or `timeout`. An `after*` handler that throws is also recorded as `hook-cancelled`, though nothing was cancelled. The event's `scope` is `site`, and its metadata holds `hookName`, `phase`, `source`, `priority` and `durationMs`. See [audit.md](audit.md) for the audit log.

## Trust posture

Hooks are code running in the admin process with full Node access: site-local hooks are your code, and npm packages run with the same access. Vet packages before installing them. `ctx.principal` tells a hook who triggered the operation so it can decide what to do; nothing limits the hook's own code to that person's capabilities. The only restriction is that `ctx.storage` can't write.

## Two registrations of the same factory

Call a factory twice with different options to register it twice. Both register and both fire on every matching event, and the audit log records both with the same `source`. To tell them apart, the factory has to accept a name and pass it as `options.name`; without one, the handler's name defaults to the contribution's `source`:

```ts
// sites/multi/site.config.ts
import { defineSite } from 'gazetta'
import { slackNotify } from '../../admin/hooks/slack-notify.js'

export default defineSite({
  name: 'My Site',
  admin: {
    hooks: [
      slackNotify({ webhookUrl: process.env.SLACK_WEBHOOK_EDITORS!, name: 'slack-editors' }),
      slackNotify({ webhookUrl: process.env.SLACK_WEBHOOK_OPS!, name: 'slack-ops' }),
    ],
  },
})
```

## What's deferred

- **Hooks in CLI commands** — `gazetta publish` and the other commands don't run hooks yet.
- **`disable: [...]` block** — to disable a hook today, remove the contribution from the array.
- **Hot-reload of hook files** — changes require an admin restart.
- **Render-lifecycle hooks** (`beforeRender`, `afterRender`) — reserved per the rendering design pass.
- **Validation hooks** — permanently rejected (validators are pure functions; not hooks-in-disguise).
- **Fire-and-forget mode** — hooks block the operation, up to their timeout.
