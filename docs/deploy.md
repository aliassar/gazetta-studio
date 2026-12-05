# Deploy

How to deploy Gazetta to edge platforms and static hosts. This page is the reference for `gazetta deploy` and its adapters; for a setup from start to finish, see [cloudflare.md](cloudflare.md) (Cloudflare Workers) or [self-hosted.md](self-hosted.md) (your own server or a container).

## The model

Two commands; they're independent:

| Command | What it does |
|---|---|
| `gazetta publish <target>` | Writes content bytes to `target.storage`. Run on every content change. |
| `gazetta deploy <target>` | Configures the platform (deploys worker code). Run on initial setup + infrastructure upgrades. |

Neither command runs or waits for the other.

## Configure a target's deploy adapter

```ts
import { defineSite, r2Storage, cloudflareWorkersDeploy } from 'gazetta'

export default defineSite({
  targets: {
    production: {
      type: 'dynamic',
      environment: 'production',
      storage: r2Storage({
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
        bucket: 'my-site',
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      }),
      siteUrl: 'https://my-site.com',
      deploy: cloudflareWorkersDeploy({
        apiToken: process.env.CLOUDFLARE_API_TOKEN!,
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
        name: 'my-site',
        bucket: 'my-site',
      }),
    },
  },
})
```

Run:

```bash
npx gazetta publish production    # writes content to R2
npx gazetta deploy production     # deploys the worker
```

## Available adapters

### `cloudflareWorkersDeploy()`

Cloudflare Workers + R2. Bundles a worker that reads content from R2 at request time.

```ts
cloudflareWorkersDeploy({
  apiToken: process.env.CLOUDFLARE_API_TOKEN!,    // required
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,  // required
  name: 'my-site',                                 // worker name + workers.dev subdomain
  bucket: 'my-site',                               // R2 bucket name (binding: SITE_BUCKET)
  middleware: './worker/middleware.ts',            // optional: your routes and middleware for the worker
})
```

`middleware` names a module whose default export the worker runs before serving pages; see [cloudflare.md](cloudflare.md#customization).

Supports: `type: 'dynamic'` targets (ESI assembly at edge).

With `target.siteUrl` set, the deploy attaches the worker to the `siteUrl` hostname (apex or subdomain) as a Cloudflare [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), which covers every path on that hostname. Cloudflare creates the DNS record and certificate; it refuses a hostname that already has a CNAME record. See [cloudflare.md](cloudflare.md).

The adapter runs the Wrangler installed in your project, an optional peer dependency: install it with `npm i -D wrangler`, so your lockfile pins its version. Without it, `gazetta deploy` stops and prints that command.

At deploy time the adapter passes the factory's `apiToken` and `accountId` to Wrangler. The token needs the permissions listed in [cloudflare.md](cloudflare.md#worker-deploy-token-for-gazetta-deploy). Find your account ID in the Cloudflare dashboard URL: `dash.cloudflare.com/<account-id>`.

### Other adapters

Planned, not yet available:

| Adapter | Issue | Target types |
|---|---|---|
| `cloudflarePagesDeploy` | [#204](https://github.com/gazetta-studio/gazetta-studio/issues/204) | `static`, `dynamic` |
| `vercelEdgeDeploy` | [#206](https://github.com/gazetta-studio/gazetta-studio/issues/206) | `dynamic` |
| `netlifyStaticDeploy` | [#209](https://github.com/gazetta-studio/gazetta-studio/issues/209) | `static` |
| `cloudflarePagesStaticDeploy` | [#210](https://github.com/gazetta-studio/gazetta-studio/issues/210) | `static` |
| `netlifyEdgeDeploy` | [#207](https://github.com/gazetta-studio/gazetta-studio/issues/207) | `dynamic` |
| `denoDeployDeploy` | [#205](https://github.com/gazetta-studio/gazetta-studio/issues/205) | `dynamic` |
| `githubPagesDeploy` | [#208](https://github.com/gazetta-studio/gazetta-studio/issues/208) | `static` |
| `s3StaticDeploy` | [#211](https://github.com/gazetta-studio/gazetta-studio/issues/211) | `static` |
| `azureBlobStaticDeploy` | [#212](https://github.com/gazetta-studio/gazetta-studio/issues/212) | `static` |

Until the static adapters ship, you deploy a static target yourself by uploading its storage or pointing a static host at it. That makes the target's `.gazetta/` folder (audit log, page history) public unless you block or exclude it. A target whose storage a host serves directly should be public: that is the default for cloud storage (`publicStorage` left out), and a public target keeps no history or audit, so there is nothing sensitive to leak. See [Where Gazetta keeps its own files, and when they're public](audit.md#where-gazetta-keeps-its-own-files-and-when-theyre-public).

The static adapters will copy only site files to the host: paths that `gazetta serve` would serve (`isPublicSitePath`), never `.gazetta/` or Gazetta's manifest files. They declare that they do, so their targets default to private storage and keep history and audit.

## Container hosts (Fly.io, Cloud Run, Railway, Render)

These platforms run `gazetta serve` inside a container. **No Gazetta deploy adapter** — use the platform's own CLI from CI or your local machine:

```bash
flyctl deploy        # Fly.io
gcloud run deploy    # Cloud Run
railway up           # Railway
render deploys create <service-id>   # Render
```

The Dockerfile's entrypoint is `gazetta serve`, which listens on the `PORT` variable these platforms set when no `-p` is given; [self-hosted.md](self-hosted.md#docker) has one to start from. The running container reads from `target.storage` at request time, just like a worker does. Your CI runs `npx gazetta publish` to write content, and the platform CLI to push the container image.

Per-platform Dockerfile + CI recipes are filed as [#213](https://github.com/gazetta-studio/gazetta-studio/issues/213).

## Missing keys

A factory called without a required option, such as `process.env.CLOUDFLARE_API_TOKEN!` with the variable unset, doesn't stop the site from loading. `npx gazetta dev` and publishing to other targets work; `npx gazetta deploy production` (or a publish to that target, for a storage key) stops with the message naming the missing option and its variable, and `npx gazetta validate --severity warn` lists every target with a missing option.

## Validation

Two validators surface deploy-related issues at `npx gazetta validate`:

- **`deploy-target-type-supported`** (error severity) — flags target.type incompatible with adapter.supports. E.g., `type: 'dynamic'` paired with a `['static']`-only adapter.
- **`target-deploy-coverage`** (info severity) — reminds operators that non-local runtime-constrained targets without a `deploy:` field rely on container-host deploy tooling (tracked in [#213](https://github.com/gazetta-studio/gazetta-studio/issues/213)). Targets with `environment: 'local'` or no `environment` setting are skipped, because the default environment is local.

## Error messages

| Error class | When | Operator action |
|---|---|---|
| `DeployConfigError` | `execute()` throws when the factory was called without a required option, or when the adapter needs a tool your project doesn't have (Wrangler, for `cloudflareWorkersDeploy`) | Set the variable the message names, or install the tool it names (`npm i -D wrangler`) |
| `DeployAuthError` | Adapter execute() rejects credentials at deploy time | Check API token + account ID |
| `DeployTransportError` | Network / platform SDK failure (timeout, 5xx, DNS) | Retry or investigate platform status |
| `DeployContentError` | Reserved for adapters that upload the target's stored files; none of today's adapters throw it | Run `npx gazetta publish <target>` first |
