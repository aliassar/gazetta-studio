# Audit log

The admin records saves, publishes, archives, history restores and the other actions listed below as structured audit events. It writes every event to one log, under `.gazetta/audit/` on the editing target (the target you save to), whichever target an action touches; see [Where events live](#where-events-live). You read it in the admin's audit drawer (top-bar active-target menu → "View audit log") and through `GET /api/v1/audit`.

Audit is **on by default**. Zero config: every Gazetta admin process records to a per-instance JSONL file; the admin drawer reads from it. Operators add config when they want pseudonymization, source-IP recording, retention windows, or external sinks (when those ship).

## What gets recorded

Each event captures **what happened** + **who did it** + **what they touched**:

```jsonc
{
  "timestamp": "2026-05-04T14:23:05.000Z",
  "actor": {
    "id": "6a1f0c2e-…",
    "email": "alice@example.com",
    "role": "editor",
    "trustMode": "cloudflare-access",
    "capabilities": ["read:*", "edit:*", "publish:non-production"]
  },
  "action": "save",
  "outcome": "success",
  "scope": { "kind": "page", "name": "home" },
  "channel": "token",
  "runId": "fix-headings-1",
  "tokenId": "8c4f…",
  "elevated": false,
  "metadata": {
    /* optional, action-specific extras */
  }
}
```

The actor is a snapshot of the person at the time of the action: `id` is the identity provider's stable subject (with `cloudflare-access`, the JWT's `sub`, or `identity_nonce` when there's no `sub`), not the email address; `email` when the provider sends one; the `role` they had; and, unless `actorPseudonym: 'sha256'` is set, the `capabilities` that role granted. With pseudonymization on, `id` is a salted hash and `email` and `capabilities` are left out. With `trust: 'none'`, the actor's `id` is `unknown` and its role `admin`.

Every event made through the admin says how the request came in:

- **`channel`**: `browser`, or `token` for a command-line client such as `gz` signed in as the person (see [Signing in from the command line](auth.md#signing-in-from-the-command-line)). The actor is always the person.
- **`runId`**: the agent run the request belongs to, from the request's `Gazetta-Run` header (1 to 64 letters, digits, `.`, `_` or `-`; anything else is refused with `400`). Absent when the header isn't sent.
- **`tokenId`** and **`elevated`**: for a token request, the token that made it and whether an elevation covered it.

History revisions record the same fields, and the person who made the change as their author.

Recorded actions:

| Action              | When                                                           |
| ------------------- | -------------------------------------------------------------- |
| `save`              | A page or fragment is created (`POST`, `metadata.created`) or saved (`PUT`); an asset is uploaded, its file replaced, or its alt text or a language version changed (`metadata.locale` or `metadata.theme` names the version); a write refused for lack of an `edit:` capability |
| `publish`           | Content is published to a target from the admin: one event per target, so a publish to staging and production records two. A fetch into the editing target (`POST /api/v1/fetch`) records one, with `metadata.source` naming the target fetched from |
| `publish-request`   | A publish to a target that requires approval creates a request instead: one event per request, with `metadata.targetName` and `metadata.requestId` |
| `delete`            | An asset is deleted, or replaced with another (`metadata.replacedWith` names it); a request refused for lack of a `delete:` capability. Deleting a page or fragment records `archive` or `purge` |
| `archive`           | A page or fragment is archived, including `DELETE /api/v1/pages/:name` and `/api/v1/fragments/:name`, and a create that replaces an archive |
| `unarchive`         | An archived page or fragment is restored                       |
| `purge`             | An archived page or fragment is deleted for good, including `DELETE …?permanent=true` |
| `rename`            | A page, fragment or asset is renamed (for an asset, `metadata.newName`) |
| `create-redirect`   | A redirect is created (`metadata.aliasOf` names where it points) |
| `restore`           | A history undo or rollback runs                                |
| `review-submit`     | Content is submitted for review                                |
| `review-approve`    | Content under review is approved                               |
| `review-reject`     | Content under review is rejected (`metadata.comment` holds the reason) |
| `review-withdraw`   | A review is withdrawn, by its submitter or by archiving the item |
| `ai-suggest-alt`    | An AI alt-text suggestion is requested for an asset (`metadata.refused` says whether the model declined) |
| `hook-fired`        | A save, publish or upload hook runs (`metadata.source` and `metadata.hookName` name it) |
| `configure-roles`   | Reserved for role-mapping changes; nothing records it yet      |
| `login-approve`     | A command-line sign-in is approved, or an approval is refused (outcome `forbidden` or `unauthenticated`) |
| `login-deny`        | A command-line sign-in is denied                               |
| `grant-revoke`      | A command-line sign-in is revoked                              |
| `elevation-approve` | An elevation is approved, or an approval is refused (outcome `forbidden` or `unauthenticated`) |
| `elevation-deny`    | An elevation is denied                                         |
| `elevation-end`     | An elevation is ended early, by the client or in the browser (one that runs out records nothing) |
| `sign-in`           | A write request was refused before a route was matched (below), or the count of such refusals for an hour |

Not recorded today: `gazetta publish`, `gazetta undo` and the other command-line commands; only the admin records events.

Recorded outcomes:

| Outcome             | Meaning                                                                           |
| ------------------- | --------------------------------------------------------------------------------- |
| `success`           | The action completed                                                              |
| `validation-failed` | A save or publish was refused because validators flagged blocking issues          |
| `forbidden`         | A write was refused by a capability check (capability middleware, or a route's own gate) |
| `unauthenticated`   | A write came with no identity and was refused                                     |
| `hook-cancelled`    | A `before*` hook threw, cancelling the save or publish (also on the `hook-fired` event) |
| `timeout`           | A hook ran past its time limit (`hook-fired` events)                              |
| `write-failed`      | A publish didn't reach every item on that target; `metadata.failedItems` lists the items and why. Also the second event when a write fails after strict mode recorded it |

`forbidden` and `unauthenticated` are recorded for write attempts only (`edit:`, `delete:`, `archive:`, `publish:` and `restore:history` checks; an `archive:` refusal is recorded as `archive`). A refused read, such as a `403` from `GET /api/v1/audit`, isn't recorded.

### Refused sign-ins

A write request (POST, PUT, PATCH or DELETE) to `/api/*` refused before a route is matched is recorded as `action: 'sign-in'`, `outcome: 'unauthenticated'`, scope `site`, with the request's `method`, its `path` cut to 200 characters, and the `check` that refused it in `metadata`:

| `check`        | Refused because                                                                  |
| -------------- | -------------------------------------------------------------------------------- |
| `token`        | `GAZETTA_TOKEN` is set and the request has no matching bearer token              |
| `credentials`  | The credential is invalid: a JWT that fails verification, a malformed identity header, an invalid Gazetta token |
| `proxy`        | The request didn't come through a trusted proxy (`trustedProxies`, or Tailscale Serve) |
| `unverifiable` | The identity provider's key endpoint or verification service couldn't be reached, timed out or answered with a server error |
| `no-role`      | A verified user matched no role in `roleMapping` and no `defaultRole` is set    |

A `no-role` row's actor is the verified user, pseudonymized when `actorPseudonym` is set; the others record actor `unknown`, since nobody's identity was verified. A row records the connection's address as `sourceIp`, not a forwarding header, except on `no-role` rows: before the identity provider has accepted a request, its forwarding headers could have been written by the sender. A refusal from an identity provider that doesn't say which check refused it is recorded as `credentials`.

Refused writes from senders without a verified identity share one allowance per instance, together with the `unauthenticated` events the capability check records for a request with no credential at all. Each instance records the first 20 of these a day (UTC) in full and counts the rest. Refusals of users who match no role have their own allowance, counted the same way. When an hour in which something was counted ends, one `sign-in` row is written for it: actor `unknown`, scope `site`, and in `metadata` the `hour` and one count per check (`token`, `credentials`, `proxy`, `unverifiable`, `no-role`), plus `none` for requests with no credential. Quiet hours write nothing.

The allowance lives in the instance's memory: a restart starts a new one and loses the current hour's count, and each replica has its own.

Read requests refused before a route is matched, and refused draft-preview renders (`POST /preview/*`), aren't recorded.

Outcome is required on every event. Failure outcomes (`validation-failed`, `forbidden`, `unauthenticated`) record what the user **tried** to do — useful for forensics ("which editor tried to publish to prod last Friday?").

## Where events live

On the editing target (the first target with `editable: true`, the one the admin saves to), under `.gazetta/audit/`. Every event goes there, including publishes to other targets: a publish from `local` to `production` is recorded in `local`'s log, and `production` gets no `.gazetta/audit/` folder. The audit drawer and `GET /api/v1/audit` read that one log, whichever target is active in the admin, and the retention pruner runs on it. If the editing target's storage is public, the events go to the first target with private storage instead ([Where audit events for a public target go](#what-a-public-target-keeps)).

```text
editing-target-root/        # for example targets/local/
├── pages/
├── fragments/
└── .gazetta/
    ├── history/
    └── audit/
        ├── events-pod-abc-123.jsonl    # one file per admin instance
        └── events-pod-def-456.jsonl
```

One JSONL file **per admin instance**: on Cloud Run the revision id (`K_REVISION`) plus a random suffix, since every instance of a revision shares the revision id; elsewhere `os.hostname()` (the pod name on Kubernetes), or 8 random hex characters when there's no hostname. On Cloud Run, an instance that restarts starts a new file. Multiple admin instances writing concurrently never collide because each owns its own file. The `GET /api/v1/audit` route aggregates across files.

The `.gazetta/audit/` directory is gitignored — audit events are runtime state, not source.

## Where Gazetta keeps its own files, and when they're public

Targets keep Gazetta's own files in their storage, next to the published pages: a `.gazetta/` folder, and manifests and sidecar files beside each page, fragment and asset:

| Files | Where | What's in them | Why it matters |
|---|---|---|---|
| `.gazetta/audit/` | The editing target only (or the first private target, see [Where events live](#where-events-live)) | Who saved, published, archived or restored what, and when | Actor IDs, email addresses and capabilities, unless `actorPseudonym: 'sha256'` is set |
| `.gazetta/history/` | Every target with history on (the default for private storage) | Every past version of every page and fragment, and the bytes of replaced or deleted assets, for undo and rollback | Includes content and images you later removed or never meant to publish |
| `.gazetta/review/` | Targets where content is reviewed | Review state per page or fragment, and who approved it | Approvers' actor IDs |
| `.gazetta/publish-requests/` | The target a publish request comes from | Who asked to publish what | Actor IDs |
| `.gazetta/auth/` | The editing target | Command-line sign-ins: who signed in, from which machine | Personal data |
| `.gazetta/fragment-deps/`, `.gazetta/asset-refs/`, `.gazetta/alias-targets/`, `.gazetta/deps-of/` | Every private target | Which pages use which fragments and assets, and which archives redirect where | The site's structure; low risk |
| `.gazetta/publish-generation` | Every target | A publish id the Cloudflare worker uses for its cache key | None |
| `page.json`, `fragment.json`, `<name>.asset.json` and their language versions (`page.fr.json`, …) | Next to each page, fragment and asset on private targets | The content as edited, plus fields not meant for visitors: `reviewState`, `archived`, `aliasOf`, and on asset manifests `uploadedBy` | Unpublished fields and a person's identifier |
| `.{hash}.hash`, `.pub-…` | Next to each published page and fragment, on every target | Content hashes, publish times and noindex flags | Low risk: the pages are already public |

Visitors never need these files. Whether they *can* get them depends on how the target's storage reaches the web.

### Safe: Gazetta serves the site

These answer 404 for `/.gazetta/…`, for manifests and for the per-page sidecar files:

- The Cloudflare worker (`cloudflareWorkersDeploy()`, see [`cloudflare.md`](cloudflare.md)), as long as the R2 bucket itself is private. If you turn on public access for the bucket (an `r2.dev` URL or a custom domain connected to the bucket), every object in it is served directly, without the worker, `.gazetta/` included.
- `gazetta serve`, on any target type (static, ESI and dynamic)
- A filesystem target that only `gazetta serve` or `gazetta dev` reads and that is never uploaded anywhere

The worker and `gazetta serve` refuse private paths with a 404: any path with a segment that starts with `.` (so `.gazetta/` and the per-page `.{hash}.hash` and `.pub-…` files), except a first segment of exactly `.well-known`, and Gazetta's manifest files wherever they sit: `page.json`, `page.<anything>.json`, `fragment.json`, `fragment.<anything>.json`, `<name>.asset.json` and `<name>.asset.<anything>.json`. These names are reserved, so a file with one of them in your site's `public/` folder isn't served either.

### Not safe: the storage is the public site

If the web server or host serves the storage folder or bucket directly, `.gazetta/` is downloadable like any other file, for example `https://your-site/.gazetta/audit/events-….jsonl`. This happens when:

- An S3 or Azure Blob static website points at the target's bucket or container
- The target's R2 bucket has public access turned on, even when a worker also serves the site. Public access exposes the whole bucket, not a path, and is off by default. To block `/.gazetta/` you need a custom domain on the bucket with a WAF rule and the `r2.dev` URL turned off ([Cloudflare: public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/)).
- A filesystem target's folder (such as `./dist/production`) is uploaded as-is to a static host, or served by nginx, Caddy or Apache

### Telling Gazetta whether storage is public: `publicStorage`

Each target can say whether visitors can reach its storage:

```ts
targets: {
  local: {
    storage: filesystemStorage({ path: './targets/local' }),
    publicStorage: false,          // the editing folder; nobody serves it
  },
  production: {
    environment: 'production',
    storage: r2Storage({ /* ... */ }),
    publicStorage: false,          // bucket is private; only the worker serves it
  },
},
```

When `publicStorage` is left out, Gazetta assumes the storage is **public**, unless the target is `filesystemStorage()` with `editable: true`, or its deploy adapter copies only site files to the host. `environment` doesn't count: it defaults to `'local'`, so it can't show that a bucket is private.

What follows from the setting:

- A public target defaults to `editable: false`. Setting `editable: true` on it is a validation error: an editing target keeps history, so its storage must be private.
- `history: { enabled: true }` on a public target is a validation error.
- A public target whose storage still holds history, audit, review, CLI sign-ins (`.gazetta/auth/`) or publish requests (`.gazetta/publish-requests/`) is a validation error: "`production` is public but still holds history; run `gazetta state remove production`." See [Removing Gazetta's state from a target](#removing-gazettas-state-from-a-target).
- A target assumed public (no `publicStorage` set) gets one info line in `gazetta validate` and when the admin starts: "storage assumed public, so history and audit aren't kept. Set `publicStorage: false` if visitors can't reach it."

`gazetta init`, the starter and gazetta.studio set `publicStorage` on every target.

### What a public target keeps

On a public target, Gazetta writes under `.gazetta/` only what is safe for visitors to see:

- **Not kept:** history (so undo and rollback aren't available there), the audit log, review state, CLI sign-ins and publish requests. Publish requests are kept on the source you publish from.
- **Not kept yet:** the dependency indices (`.gazetta/fragment-deps/`, `.gazetta/asset-refs/`, `.gazetta/alias-targets/`, `.gazetta/deps-of/`). They will be once a target's indices describe only what was published to it ([#1093](https://github.com/gazetta-studio/gazetta-studio/issues/1093)).
- **Kept:** `.gazetta/publish-generation`, a publish id the Cloudflare worker uses for its cache key.

Publishing to a public target also copies no manifests: no `page.json`, `fragment.json` or `<name>.asset.json`, nor their language versions. They hold fields that aren't for visitors (review state, who uploaded an asset), and nothing on a public target needs them. The rendered pages, asset files and the per-page `.{hash}.hash` and `.pub-…` files are still written, so the next publish still skips what hasn't changed. Manifests an earlier publish wrote there stay until you delete them.

Content review isn't available on a public target either, and scheduling won't be once it's built.

**Where audit events for a public target go.** Gazetta records them on a target whose storage is private, in this order: the target the publish came from, if its storage is private; otherwise the first target in `site.config.ts` with private storage. If no target has private storage, the events aren't kept anywhere: `gazetta validate` and the admin, when it starts, print "Audit events aren't kept: no target has private storage to hold the audit log. Set `publicStorage: false` on a target visitors can't reach.", and a publish from the admin whose audit event was dropped says so in its result: "Audit event not recorded: no target with private storage keeps the audit log." External audit sinks, which would come before "nowhere", aren't available yet.

**Check what a target keeps** in the admin under "About this target" in the target menu, or from the command line with `npx gazetta targets`. Both list, per target, whether its storage is public or private and why, whether it keeps history, where its audit events go, and whether review, scheduling and the dependency indices are available. For audit events the view names the first target with private storage; a publish from a target with private storage records its events on that target instead.

A check that requests `.gazetta/` files from your live site after a publish, and stops publishing to a target that serves them, is coming ([design](../.claude/rules/design-public-storage.md)). Until then, check by hand as described below.

**Upgrading an older site:** a filesystem target that sets neither `editable: true` nor `publicStorage` counts as public, and a public target isn't editable. A site whose editing target is just `local: { storage: filesystemStorage() }` therefore has no editable target: `gazetta dev`, `validate` and `publish` stop with an error that says so. Mark the target you edit:

```ts
local: { storage: filesystemStorage(), editable: true },
```

### What to do if your storage is public

Pick one, in this order of preference:

1. **Block Gazetta's files at the host.** Return 404 for any path with a segment starting with `.` (except `/.well-known/`), which covers `/.gazetta/` and the per-page sidecar files, and for the manifest names in the table above, using your host's access rules (bucket policy, CDN rule, or web-server config). In nginx:

   ```nginx
   location ~ /\.(?!well-known/) {
       return 404;
   }
   location ~ /(page|fragment)(\.[^/]*)?\.json$ {
       return 404;
   }
   location ~ \.asset(\.[^/]*)?\.json$ {
       return 404;
   }
   ```

   Blocking only `/.gazetta/` keeps history and the audit log private, but leaves manifests (with review state and `uploadedBy`) and sidecar files downloadable.

   Then check it by requesting a file, not the folder, since some hosts refuse a folder but serve the files in it. `.gazetta/history/index.json` exists on every target with history on (the default) once something has been saved or published to it. Run it against every public URL the storage has, such as your site and an `r2.dev` URL:

   ```bash
   curl -sL -o /dev/null -w '%{http_code}\n' https://your-site/.gazetta/history/index.json
   ```

   `-L` follows redirects, so a redirect to a URL that serves the file isn't mistaken for a block. Anything but `200` means it's blocked. If you get `200`, look at what came back, since some hosts answer every missing path with their home or 404 page and status `200`:

   ```bash
   curl -sL https://your-site/.gazetta/history/index.json | head -c 200
   ```

   JSON with a `revisions` list means the file is public. An HTML page means it isn't. To also check the audit log, do the same with one of the `events-*.jsonl` file names you see in your storage.

2. **Don't upload them.** When you copy a filesystem target to a static host yourself, leave Gazetta's files out, for example:

   ```bash
   rsync -a --include '/.well-known/' --exclude '.*' \
     --exclude 'page.json' --exclude 'page.*.json' --exclude 'fragment.json' --exclude 'fragment.*.json' \
     --exclude '*.asset.json' --exclude '*.asset.*.json' \
     ./dist/production/ host:/var/www/site/
   ```

   `--exclude '.*'` leaves out `.gazetta/` and the sidecar files; the other patterns leave out manifests. Gazetta still has its copy in the target folder, so undo keeps working.

3. **At least pseudonymise the audit log.** `actorPseudonym: 'sha256'` replaces actor IDs with salted hashes and drops email addresses (see [Pseudonymization](#pseudonymization)). This does **not** protect history: past versions of your pages are still readable. Only use it on its own if that's acceptable. To turn history off for a target instead, set `history: { enabled: false }`; that also removes undo and rollback there.

### Removing Gazetta's state from a target

`gazetta state remove <target>` deletes history, audit, review, CLI sign-ins (`.gazetta/auth/`) and publish requests (`.gazetta/publish-requests/`) from a target's storage. Use it when you move a target that kept its state to public storage, and to clean up after `.gazetta/` was public:

```bash
npx gazetta state remove production
```

It lists what it will delete and asks before deleting anything; that can't be undone, and undo and rollback stop working on that target. Other files under `.gazetta/` (dependency indices, the publish id) and your pages stay. In CI, pass `--yes`; without it the command stops and deletes nothing. It works on any target, public or private.

### If it was already public

Blocking the folder stops new downloads. It doesn't remove copies made before. If the target is meant to be public, also run `gazetta state remove <target>` so the files are gone from storage, not just blocked:

- **Purge your CDN cache** for everything under `/.gazetta/`, using the method your CDN supports (some accept a `/.gazetta/*` prefix, some need every URL listed, or a full purge). Then rerun the `curl` check above to confirm the files aren't served any more.
- **Assume the files were copied**: search engines, web archives and anyone who found the URL may have them.
- **Rotate any secret that was in the exposed files**: page and fragment content, uploaded files and images, and anything else under `.gazetta/`. Every past version was readable.
- **Check whether you need to report it.** The audit log holds people's IDs and, unless pseudonymised, email addresses. Data-protection rules may require you to tell someone.

Gazetta's planned static-host deploy adapters (GitHub Pages [#208](https://github.com/gazetta-studio/gazetta-studio/issues/208), Netlify [#209](https://github.com/gazetta-studio/gazetta-studio/issues/209), S3 [#211](https://github.com/gazetta-studio/gazetta-studio/issues/211)) will leave `.gazetta/` out of what they upload ([#1070](https://github.com/gazetta-studio/gazetta-studio/issues/1070)).

## Configuration

```ts
import { defineSite } from 'gazetta'

export default defineSite({
  // ...
  admin: {
    audit: {
      provider: 'history',        // the only option today (default; can omit)
      strict: false,              // default — fail-open
      actorPseudonym: 'none',     // 'none' | 'sha256'
      recordSourceIp: 'none',     // 'none' | 'raw' | 'hashed' | 'truncated'
      trustedProxyCount: 1,       // proxies in front of the admin that append to X-Forwarded-For
      recordUserAgent: 'none',    // 'none' | 'raw' | 'truncated'
      retention: {
        events: 10000,            // optional; max event count
        maxAgeMonths: 12,         // optional; null or unset = no time limit
      },
    },
  },
})
```

All fields are optional, `provider` included. Leaving the `admin.audit` block out gives the defaults: history provider, no pseudonymization, no IP or user-agent recording, no retention.

### Privacy posture

`recordSourceIp` and `recordUserAgent` default to **off**. Operators opt in per their compliance posture and consent rules.

| `recordSourceIp` | What's stored                                                              |
| ---------------- | -------------------------------------------------------------------------- |
| `none` (default) | Nothing                                                                    |
| `raw`            | Full client IP — GDPR-personal-data; operator declares processing          |
| `hashed`         | `sha256(ip + GAZETTA_AUDIT_SOURCEIP_SALT).slice(0, 16)` — pseudonymized    |
| `truncated`      | `/24` prefix (IPv4) or `/48` prefix (IPv6) — geographic forensics only     |

`hashed` mode requires the `GAZETTA_AUDIT_SOURCEIP_SALT` environment variable. Rotating the salt breaks correlation by design — document rotation dates so forensic queries can scope by salt-era.

| `recordUserAgent` | What's stored                                                              |
| ----------------- | -------------------------------------------------------------------------- |
| `none` (default)  | Nothing                                                                    |
| `raw`             | Full UA string                                                             |
| `truncated`       | Browser family + major version (e.g., `Chrome/119`); fingerprinting detail dropped |

### Trust-mode-driven source IP extraction

When `recordSourceIp` is enabled, Gazetta extracts the client IP using the auth trust mode's correct source — never naively reading the leftmost `X-Forwarded-For` entry (which is a documented OWASP misconfiguration class).

| Trust mode          | Source                                                                          |
| ------------------- | ------------------------------------------------------------------------------- |
| `none`              | The connection's address (no proxy assumed)                                     |
| `forwarded-user`    | `X-Forwarded-For`: the `trustedProxyCount`th entry from the right               |
| `cloudflare-access` | `Cf-Connecting-IP` (Cloudflare-signed)                                          |
| `azure-easy-auth`   | `X-Forwarded-For`, `trustedProxyCount: 1` (Azure App Service appends one entry) |
| `aws-cognito`       | `X-Forwarded-For`, `trustedProxyCount: 1` (ALB appends one entry)               |
| `tailscale`         | The connection's address (`127.0.0.1` behind Tailscale Serve)                   |

Each proxy appends the address it received the request from to `X-Forwarded-For`, so with `trustedProxyCount` proxies in front of the admin (default 1) the client is that many entries from the right; entries further left came from the client and are ignored.

A row for a request with no verified identity (actor `unknown`), such as the `unauthenticated` event the capability check records for a write with no credential, records the connection's address whatever the trust mode, as [refused sign-ins](#refused-sign-ins) do: nothing has checked who sent the request, so its forwarding headers could have been written by the sender.

When the configured header is missing, or `X-Forwarded-For` has fewer entries than `trustedProxyCount` (proxy misconfiguration), `sourceIp` is omitted from the event entirely — explicitly absent is more honest than `'[unparseable]'`.

### Pseudonymization

`actorPseudonym: 'sha256'` replaces `actor.id` with a salted hash:

```text
actor.id  =  sha256(upstream-sub + GAZETTA_AUDIT_ACTOR_SALT).slice(0, 16)
```

When pseudonymization is on, `actor.email` is also redacted (low-entropy emails give weak pseudonymization; we drop them).

When to opt in:

- External-sink configurations where audit events leave Gazetta's process boundary (compliance contexts where the sink might be compromised)
- Regulated contexts demanding pseudonymization-by-default
- Multi-tenant SIEM correlation where you want shared hashes across systems (use a shared salt) without sharing raw subjects

The salt is a credential. Store it in `GAZETTA_AUDIT_ACTOR_SALT` env var; never in `site.config.ts`. 16+ random bytes. Document the creation date as part of operational records.

Salt rotation breaks historic correlation by design — rotate per security policy (annually is typical).

## Retention

Audit retention is configurable independently from history retention because compliance regimes specify retention windows that don't match content history budgets:

```ts
admin: {
  audit: {
    provider: 'history',
    retention: {
      events: 10000,        // max events kept; oldest evicted when exceeded
      maxAgeMonths: 72,     // 6 years for HIPAA; null = no time limit
    },
  },
}
```

Set one or both:

| Configuration                            | Behavior                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| Neither set                              | Audit accumulates indefinitely (operator's choice)                      |
| `events` only                            | Hard cap on count; oldest evicted globally across instance files        |
| `maxAgeMonths` only                      | Rolling cutoff; events older than N months evicted                      |
| Both                                     | Age cutoff first, then count cap on the survivors                       |

The pruner runs at admin boot + every 6 hours. Background work; never blocks operations. Pruner failures fail-open — audit just accumulates until the next successful run.

With several admin instances, each instance's pruner trims its own file (`events-pod-A.jsonl`) at any time. It trims another instance's file (`events-pod-B.jsonl`) only once nothing has been appended to it for 7 days, because a rewrite could otherwise drop an event that instance is writing. Instance names change whenever an instance restarts on Cloud Run, Kubernetes or Fly, so most files belong to instances that have stopped: those files are trimmed to both `events` and `maxAgeMonths` too, at most 7 days late, and deleted once a trim leaves them empty. Before trimming another instance's file the pruner reads it again and leaves it alone if it changed. The `events` cap counts events across all files (oldest events anywhere lose), but a file that had an event in the last 7 days is trimmed only by its own instance's pruner.

## Strict mode (compliance contexts)

Default is **fail-open**: audit failures never block writes. Per [Universal Provider Requirement #5](../.claude/rules/design-plugins.md). Each failed write logs one JSON line to stderr with `"module": "admin-api.audit"`, naming the provider, the kind of failure and the reason and, when the request sent one, its `X-Request-Id`; never the event itself. Alert on that line to catch the failure.

For HIPAA / SOC 2 contexts where "audit recording confirmed successful" is a hard prerequisite for the write to proceed:

```ts
admin: {
  audit: {
    provider: 'history',
    strict: true,   // any provider failure blocks the write
  },
}
```

Strict mode trades availability for compliance. A storage outage that would otherwise lose an audit record now also blocks the user's save until the issue resolves. Use it only when your compliance posture requires it.

### Record-then-write order

Under strict mode the handler records the event **before** writing:

1. The event is recorded in its success shape (action, actor, scope, outcome `success`).
2. If recording fails (`failed > 0` across providers), the write is refused: the response is a typed `AUDIT_FAILED` error (HTTP 500) and nothing changes on disk.
3. If the write itself then fails after a successful recording, a **second event** with outcome `write-failed` records the failure, so the log does not claim a change that never happened.

This applies to page and fragment saves, publishes, and asset uploads. Creating a page or fragment, the other asset writes and fetches are recorded after the write, in strict mode too. With `strict: false` (the default) none of this happens: writes proceed regardless of recording failures, matching the fail-open behaviour above.

## Reading the audit log

### Admin drawer

Open the top-bar active-target menu → "View audit log". The drawer shows the editing target's log whichever target is active. It shows:

- Filter controls (action / outcome / scope kind / actor)
- Inline events list (newest first)
- Outcome badges (success / warn / error)
- Per-event metadata (target name, restored revision id, etc.)

When the configured providers include both queryable (`history`) and external sinks (when those ship), the drawer composes both:

| Configuration                     | Drawer state                                                  |
| --------------------------------- | ------------------------------------------------------------- |
| `history` only                    | Inline events list                                            |
| `history` + external sink with link | Inline events + footer link "Also in: cloudwatch"           |
| External sink only, with link     | "Audit lives in cloudwatch — [link]" (no inline list)         |
| External sink only, no link       | "Configure history as a peer provider for in-admin browsing"  |

### `GET /api/v1/audit`

Programmatic access. Same filter shape as the drawer. Under `gazetta dev` and `gazetta admin` the admin is mounted at `/admin`, so the URL is `/admin/api/v1/audit`; send `Authorization: Bearer $GAZETTA_TOKEN` when `GAZETTA_TOKEN` is set. The route has no `target` filter: it reads the one log described in [Where events live](#where-events-live).

```text
GET /admin/api/v1/audit?action=save&outcome=success&scopeKind=page&scopeName=home&actor=alice&since=2026-05-01T00:00:00Z&until=2026-05-31T23:59:59Z&limit=100
```

Response:

```jsonc
{
  "events": [
    {
      "timestamp": "...",
      "actor": { "id": "...", "role": "editor", "trustMode": "..." },
      "action": "save",
      "outcome": "success",
      "scope": { "kind": "page", "name": "home" }
    }
    // ...
  ],
  "externalSinks": [
    /* { name, url|null } per non-queryable provider */
  ]
}
```

Default limit 100, max 1000. Newest events first.

## Capability gating

`GET /api/v1/audit` requires the `read:audit-log` capability. **Built-in role assignments**:

| Role     | Has `read:audit-log`?     |
| -------- | -------------------------- |
| `admin`  | Yes (via root wildcard `*`) |
| `editor` | **No** (`read:*` is wildcard-exempt for audit) |
| `viewer` | **No** (`read:*` is wildcard-exempt for audit) |

This matches the design's "viewers don't see audit by default" rule. Operators wanting non-admin audit access declare a custom role with the explicit grant:

```ts
admin: {
  auth: {
    trust: 'cloudflare-access',
    teamDomain: 'acme',
    roles: {
      auditor: { capabilities: ['read:*', 'read:audit-log'] },
    },
    roleMapping: {
      claim: 'groups',
      map: { 'gazetta-auditors': 'auditor' },
    },
  },
}
```

Members of the upstream group `gazetta-auditors` get full read access including audit; without `read:audit-log` in their role's capability list, the drawer's API call returns 403. The mapping only works when `claim` names the claim that carries the user's groups (see [Group-claim → role mapping](auth.md#group-claim-role-mapping)).

## Recommended deployment patterns

### Single-server admin (default)

Out of the box. `history` provider, zero config, retention to taste.

```ts
admin: {
  audit: {
    provider: 'history',
    retention: { events: 10000 },
  },
}
```

### Multi-instance (Cloud Run / Kubernetes)

Per-instance JSONL files mean concurrent appenders never race. No coordination needed. On Cloud Run each instance names its file after `K_REVISION` (set automatically) plus a random suffix, so instances of one revision don't share a file; on Kubernetes the pod name from `os.hostname()` names it.

### Compliance: history + future external sink

External-sink providers (an HTTP webhook, a file, CloudWatch and others) aren't available yet. When they ship, the plan is to run `history` and the external sink side by side: the in-admin drawer keeps reading `history`, and the sink keeps a tamper-evident copy. Until then, run `history` and back up the `.gazetta/audit/` folder with your platform's storage backups.

## What audit doesn't cover

Out of scope for v1:

- **Read events** (every API GET) — compliance-tier; deferred until SOC 2 / HIPAA demand
- **External sink providers** (CloudWatch, Azure Monitor, syslog, OpenTelemetry, HTTP webhook, file) — v2 demand-driven
- **Index sidecars** for sub-second queries at very large scale (>100K events) — kicks in when query latency p95 crosses 2 seconds
- **A command-line query** (`gazetta audit query`) — not planned yet; use `GET /api/v1/audit`
- **Right-to-be-forgotten scrub command** — not planned yet

## Tampering

The audit log lives in the editing target's writable storage; anyone with write access to that storage can edit or delete the JSONL event files. v1 accepts this; external-sink providers (v2) are the upgrade path for high-stakes operators who need tamper-evident logs.

## Reference

- [`design-audit.md`](../.claude/rules/design-audit.md) — full design pass
- [`design-auth-rbac.md`](../.claude/rules/design-auth-rbac.md) — capability vocabulary + Principal type
- [`design-plugins.md`](../.claude/rules/design-plugins.md) — Universal Provider Requirements
