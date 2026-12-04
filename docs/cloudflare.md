# Cloudflare Deployment

Deploy Gazetta sites to Cloudflare Workers + R2. Pages are pre-rendered and stored in R2, assembled at the edge by a Worker.

## How it works

```
gazetta publish → pre-render pages/fragments → upload to R2
                                              → purge CDN cache

Cloudflare Worker → fetch page from R2
                  → resolve fragment ESI placeholders
                  → assemble full HTML
                  → cache at edge
                  → serve to browser
```

## Setup

These steps add a `production` target to a site made with `gazetta init`. The paths assume init's layout, where the site lives in `sites/main/`.

You need:

- A Cloudflare account. Find your account ID in the dashboard URL: `dash.cloudflare.com/<account-id>`.
- For a custom domain, a zone for it on that account. `gazetta deploy` creates the DNS record and certificate (step 4). Without a `siteUrl`, the site is served at `https://<name>.<your-subdomain>.workers.dev`.

### 1. Get credentials

This section covers **storage credentials** (R2 token) and **deploy credentials** (Worker deploy). For **admin user authentication** (Cloudflare Access protecting the admin panel) see [`auth.md`](auth.md) — the `cloudflare-access` trust mode handles JWT verification against your team's published JWKS automatically.

Install the S3 client that `r2Storage` uses and Wrangler, which `gazetta deploy` runs (optional peer dependencies `gazetta init` doesn't install, so your lockfile pins their versions), and sign Wrangler in to your account; the next step uses it to create the bucket:

```bash
npm install @aws-sdk/client-s3 @aws-sdk/lib-storage
npm i -D wrangler
npx wrangler login
```

#### R2 API token (storage credentials)

R2 uses S3-compatible API tokens — same path for local dev and CI.

Create the R2 API token at [dash.cloudflare.com](https://dash.cloudflare.com) → R2 →
Manage R2 API Tokens → Create API Token. Pick "Object Read & Write" and scope it to
your bucket (or all buckets, if you haven't created it yet). The dashboard shows the access key ID and secret access key once — copy both.

#### Worker deploy token (for `gazetta deploy`)

Worker deploy needs a separate Cloudflare API token at
[dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens)
with these permissions:

| Permission | Access |
|-----------|--------|
| Account / Workers Scripts | Edit |
| Account / R2 | Edit |
| User / User Details | Read |
| User / Memberships | Read |
| Zone / Workers Routes | Edit |
| Zone / Cache Purge | Purge |
| Zone / Zone | Read |

Set **Zone Resources** to your zone or "All zones".

#### Local .env file

Put all three in `sites/main/.env` (gitignored by `gazetta init`):

```
R2_ACCESS_KEY_ID=your-r2-access-key
R2_SECRET_ACCESS_KEY=your-r2-secret-key
CLOUDFLARE_API_TOKEN=your-cloudflare-api-token
```

The CLI loads it before it reads `site.config.ts`. Skipped when `CI=true`: CI passes them as environment variables instead ([GitHub Actions](#github-actions)).

### 2. Create the R2 bucket

```bash
npx wrangler r2 bucket create my-site
```

### 3. Add a production target to site.config.ts

Keep the `local` (and `staging`) targets `gazetta init` wrote, and add `production` next to them. `local` is where you edit: without an editable target, every command stops with "No editable target".

```ts
import { cloudflareWorkersDeploy, defineSite, filesystemStorage, r2Storage } from 'gazetta'

export default defineSite({
  name: 'My Site',
  version: '1.0.0',
  systemPages: ['404'],
  targets: {
    local: {
      storage: filesystemStorage(),
      publicStorage: false,
    },
    staging: {
      storage: filesystemStorage({ path: './dist/staging' }),
      publicStorage: false,
      environment: 'staging',
    },
    production: {
      type: 'dynamic',
      environment: 'production',
      // The bucket has no public access; only the worker reads it, so it can keep history.
      publicStorage: false,
      storage: r2Storage({
        accountId: 'your-cloudflare-account-id',
        bucket: 'my-site',
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      }),
      deploy: cloudflareWorkersDeploy({
        apiToken: process.env.CLOUDFLARE_API_TOKEN!,
        accountId: 'your-cloudflare-account-id',
        name: 'my-site',
        bucket: 'my-site',
      }),
      siteUrl: 'https://mysite.com',
      cache: {
        browser: 0,
        edge: 86400,
        purge: {
          type: 'cloudflare',
          apiToken: process.env.CLOUDFLARE_API_TOKEN!,
        },
      },
    },
  },
})
```

Leave out `siteUrl` to serve the site on `workers.dev` only.

### 4. Build + Deploy (one time)

```bash
npx gazetta build                # build admin UI + custom editors/fields
npx gazetta deploy production    # deploy worker to Cloudflare
```

With `siteUrl` set, `gazetta deploy` attaches the worker to the `siteUrl` hostname as a
[Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/):
Cloudflare creates the DNS record and certificate. This works for the apex
(`mysite.com`) and for subdomains (`blog.mysite.com`), as long as the hostname is in a
zone on your Cloudflare account. A Custom Domain covers every path on the hostname, so a
path in `siteUrl` (`https://mysite.com/blog`) doesn't narrow it. Cloudflare refuses to
create a Custom Domain on a hostname that already has a CNAME record: delete that record
first. Cloudflare's docs don't say what happens to other existing records on the hostname.

### 5. Publish content

```bash
npx gazetta publish production
```

### 6. Check it worked

`gazetta deploy` prints the URL it deployed to. After publishing, request it:

```bash
curl -sfI https://mysite.com | head -5    # your siteUrl, or the workers.dev URL; expect 200, server: cloudflare
```

### What to rerun

| You changed | Run |
|---|---|
| Content (pages, fragments, assets) | `npx gazetta publish production` |
| Templates | `npx gazetta publish production` |
| The worker `name`, the site's languages, or a Gazetta upgrade | `npx gazetta deploy production` |
| `siteUrl` or `bucket` | `npx gazetta deploy production`, then `npx gazetta publish production` |

## GitHub Actions

Add the three credentials as repository secrets: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `CLOUDFLARE_API_TOKEN`.

Example workflow, for a site made with `gazetta init`:

```yaml
name: Deploy

on:
  push:
    branches: [main]
    paths:
      - 'sites/main/**'
      - 'templates/**'
      - 'package.json'
      - 'package-lock.json'

concurrency:
  group: deploy-production
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - run: npm ci

      - name: Publish to R2
        run: npx gazetta publish production
        env:
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}

      - name: Deploy worker
        run: npx gazetta deploy production
        env:
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

Name the target in each command: with more than one target, the CLI won't guess one in CI. Both steps need all three secrets, because both load `site.config.ts`. The `concurrency` group lets a running publish finish before the next one starts, so an older run can't overwrite newer content.

## Cache

### Configuration

```ts
cache: {
  browser: 0,       // max-age in seconds (0 = always revalidate)
  edge: 86400,      // s-maxage in seconds (86400 = 24 hours)
  purge: {
    type: 'cloudflare',
    apiToken: process.env.CLOUDFLARE_API_TOKEN!,
  },
}
```

- `browser`: How long the browser caches before revalidating. ETags are automatic.
- `edge`: How long the Cloudflare edge caches before refetching from R2.
- `purge`: Automatically purge the CDN cache after publish. Set `zoneId` to name the zone; without it, Gazetta asks Cloudflare for the zone of the `siteUrl` hostname, then each parent (`blog.mysite.com`, then `mysite.com`), until one is found.

Set `edge: 0` to disable edge caching entirely (no purge needed). Pages are still fast — R2 reads are low-latency.

### Per-page cache

Override target-level cache in a page manifest:

```json
// pages/dashboard/page.json
{
  "cache": {
    "browser": 0,
    "edge": 0
  }
}
```

### Cache purge behavior

| Publish | Purge |
|---------|-------|
| Fragment changed | Purge all (fragments are shared across pages) |
| Page changed | Purge that page's URL only |
| CLI publish | Purge all at the end |

### Publish generation

Every publish writes a value unique to that publish to `.gazetta/publish-generation` on the target, after the content files and before the purge, whether or not `purge` is configured. The worker includes the generation in its edge cache keys and re-reads it at most every 5 seconds, so pages update within 5 seconds of a publish. The CLI's purge-everything also frees the old cached copies; the admin route's per-page purge no longer matches the generation-keyed entries, which are unreachable and expire with `s-maxage`.

## Audit log

Audit recording is on by default — every save / publish / delete / restore writes a structured event to the target's `.gazetta/audit/events-{instance}.jsonl`. The admin runs in Node, not in the worker. See [`audit.md`](audit.md) for the full reference (privacy posture, retention, capability gating), and [Where Gazetta keeps its own files, and when they're public](audit.md#where-gazetta-keeps-its-own-files-and-when-theyre-public) before exposing the bucket.

R2-backed admin processes work the same as filesystem-backed: per-instance JSONL files mean concurrent appenders never collide on object writes. The `read:audit-log` capability gates the admin drawer; built-in `editor` and `viewer` roles do NOT grant it (wildcard-exempt). Operators wanting non-admin audit access declare a custom role with `['read:*', 'read:audit-log']`.

## Worker

The worker is a thin Hono app that:

1. Receives a page request
2. Fetches the page HTML from R2 (with ESI placeholders)
3. Fetches all referenced fragments from R2 in parallel
4. Assembles the full HTML
5. Caches the result at the edge
6. Serves with ETag for conditional requests

### Customization

To add your own routes or middleware to the worker (redirects, headers, an extra endpoint), point `cloudflareWorkersDeploy` at a module with the `middleware` option. `gazetta deploy` still generates the worker, its `wrangler.toml`, the R2 binding, the routes and the site's languages; it imports your module and passes its default export to the worker.

```ts
// sites/main/site.config.ts
deploy: cloudflareWorkersDeploy({
  apiToken: process.env.CLOUDFLARE_API_TOKEN!,
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
  name: 'my-site',
  bucket: 'my-site',
  middleware: './worker/middleware.ts',   // relative to the folder holding site.config.ts
}),
```

```ts
// sites/main/worker/middleware.ts
import type { CloudflareR2WorkerOptions } from 'gazetta/workers/cloudflare-r2'

const middleware: CloudflareR2WorkerOptions['middleware'] = (app) => {
  // www redirect
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url)
    if (url.hostname.startsWith('www.')) {
      return c.redirect(`https://${url.hostname.slice(4)}${url.pathname}${url.search}`, 301)
    }
    return next()
  })
}

export default middleware
```

The middleware runs before Gazetta serves pages. Its imports resolve from your project, so packages it uses must be installed there. A hostname the worker should also answer, such as `www.mysite.com`, needs its own route or Custom Domain in the Cloudflare dashboard: the generated `wrangler.toml` covers only `siteUrl`'s hostname.

### Deploying with Wrangler yourself

If you need a `wrangler.toml` that `gazetta deploy` can't generate, deploy the worker with Wrangler directly. Pass the site's languages to `createWorker` yourself, or pages in other languages won't fall back to the default language:

```ts
// worker/src/index.ts
import { createWorker } from 'gazetta/workers/cloudflare-r2'

export default createWorker({
  locales: ['en', 'fr'],
  defaultLocale: 'en',
  middleware: (app) => {
    // your routes and middleware
  },
})
```

```toml
name = "my-site"
main = "src/index.ts"
compatibility_date = "2024-12-01"

[[routes]]
pattern = "mysite.com"
custom_domain = true

[[r2_buckets]]
binding = "SITE_BUCKET"         # must match createWorker({ bucketBinding })
bucket_name = "my-site"
```

Keep the routes, the bucket and the languages in step with `site.config.ts` by hand.
