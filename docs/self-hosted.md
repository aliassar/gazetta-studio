# Self-Hosted Deployment

Deploy Gazetta sites on your own infrastructure — VPS, Docker, Fly.io, or any Node.js host. On a `dynamic` target, components are pre-rendered and stored in your chosen storage, and a Node server assembles each page at request time.

## How it works

```
gazetta publish → pre-render pages/fragments → upload to storage

gazetta serve   → fetch page from storage
                → resolve fragment ESI placeholders
                → assemble full HTML
                → serve with ETag + Cache-Control
```

Same assembly logic as the [Cloudflare deployment](./cloudflare.md), but runs on Node instead of a Worker. This is what a `type: 'dynamic'` target does. A `static` target (the default without a worker deploy adapter) stores whole pages at publish time instead; `gazetta serve` sends them as they are, with `Cache-Control: max-age=0, must-revalidate`, so the cache settings below don't apply to it.

## Setup

These steps add a `production` target to a site made with `gazetta init`. The paths assume init's layout, where the site lives in `sites/main/`.

### 1. Configure a target

Keep the `local` (and `staging`) targets `gazetta init` wrote, and add `production` next to them. `local` is where you edit: without an editable target, every command stops with "No editable target".

```ts
// sites/main/site.config.ts
import { defineSite, filesystemStorage } from 'gazetta'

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
      type: 'dynamic',                     // assembled at request time, so the cache settings apply
      environment: 'production',           // default is 'local'; 'production' gets the admin's confirmation
      // Served only by `gazetta serve`, which never serves `.gazetta/`, so it can keep history and audit.
      publicStorage: false,
      storage: filesystemStorage({ path: './dist/production' }),
      siteUrl: 'https://mysite.com',
      cache: {
        browser: 0,
        edge: 86400,
      },
    },
  },
})
```

Any storage provider works (operators import the factory from `gazetta`):

| Storage | Factory call |
|---------|--------------|
| Filesystem | `filesystemStorage({ path: './dist/production' })` |
| S3 / MinIO | `s3Storage({ endpoint, bucket, accessKeyId, secretAccessKey })` |
| R2 | `r2Storage({ accountId, bucket, accessKeyId, secretAccessKey })` |
| Azure Blob | `azureBlobStorage({ connectionString, container })` |

### 2. Build + Publish

```bash
npx gazetta build              # build admin UI + bundle custom editors/fields
npx gazetta publish production  # pre-render pages/fragments → write to storage
```

Name the target in every command: with more than one target, the CLI asks which one, and with `CI` set it stops with an error instead.

Publishing runs wherever the target's storage is. With `filesystemStorage`, that's the server itself (or the image build, as in the first [Dockerfile](#docker), where a content change means a new image). With S3, R2 or Azure storage, publish from your machine or CI and the server picks up the new content on the next request.

### 3. Serve pages

```bash
npx gazetta serve production -p 8080
```

Serves published pages from the target's storage. Keep the process running with your platform's process manager, for example a systemd unit:

```ini
# /etc/systemd/system/my-site.service
[Unit]
Description=my-site
After=network.target

[Service]
User=my-site
WorkingDirectory=/srv/my-site
ExecStart=/usr/bin/npx gazetta serve production -p 8080 --host 127.0.0.1
Restart=always
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

`gazetta serve` speaks plain HTTP; put a [reverse proxy](#reverse-proxy) in front of it for HTTPS. The unit runs as an unprivileged `my-site` user that can read the site folder, and `--host 127.0.0.1` lets only the proxy on the same machine reach it.

### 4. Run admin CMS (optional)

```bash
npx gazetta admin -p 3001
```

Runs the production CMS admin for content editors. Requires `gazetta build` first.

For team deployments, configure upstream auth in `site.config.ts`. Common self-hosted choice is `forwarded-user` behind oauth2-proxy / Authelia / Caddy `forward_auth`:

```ts
admin: {
  auth: {
    trust: 'forwarded-user',
    trustedProxies: ['127.0.0.1', '::1', '10.0.0.0/8'], // addresses your reverse proxy connects from
  },
}
```

See [`auth.md`](auth.md) for the full trust-mode reference (cloudflare-access, azure-easy-auth, aws-cognito, tailscale, etc.) and the role / capability vocabulary.

## Options

```bash
gazetta serve                      # asks which target when there are several; port 3000
gazetta serve production           # specific target
gazetta serve -p 8080              # custom port
gazetta serve staging -p 3001     # combine
gazetta serve --host 127.0.0.1     # listen on loopback only (default: every interface)
```

`gazetta serve` and `gazetta admin` take the port from `-p` first, then the `PORT` environment variable, then 3000. Container platforms set `PORT` and send traffic only to it (Cloud Run uses 8080, Render 10000), so a container running `gazetta serve` without `-p` listens where the platform expects. A `PORT` that isn't a whole number from 1 to 65535 stops the command with a message. `gazetta dev` ignores `PORT`.

`gazetta dev` listens on `127.0.0.1` by default, and so does `gazetta admin` until `admin.auth` is configured ([auth.md](auth.md)); with auth, `gazetta admin` listens on every interface so a proxy or load balancer can reach it. `--host` overrides any of them.

## Cache headers

The server sets response headers based on your cache config:

```ts
cache: {
  browser: 0,       // Cache-Control: max-age=0 (browser always revalidates)
  edge: 86400,      // Cache-Control: s-maxage=86400 (CDN caches for 24h)
}
```

- **ETag** — computed from assembled HTML. Browsers get `304 Not Modified` for unchanged pages.
- **max-age** — how long the browser caches before revalidating.
- **s-maxage** — how long a reverse proxy (Nginx, Varnish, CDN) caches.

Per-page cache overrides work:

```json
// pages/dashboard/page.json
{
  "cache": {
    "browser": 0,
    "edge": 0
  }
}
```

## Audit log

Audit recording is on by default — every save / publish / delete / restore writes a structured event to the target's `.gazetta/audit/events-{instance}.jsonl`. With self-hosted admin processes, the per-instance file naming uses `os.hostname()` (Kubernetes pod name on K8s; machine hostname elsewhere). See [`audit.md`](audit.md) for the full reference.

For multi-instance self-hosted deployments (Kubernetes, multi-replica VMs), per-instance JSONL files mean concurrent appenders never collide. Make sure `os.hostname()` returns a unique value per pod / VM — most platforms do this by default.

Audit events live in the same target storage as content; they're picked up by your existing target backup. The `.gazetta/audit/` directory is gitignored — runtime state, not source.

`gazetta serve` never serves `/.gazetta/…` or Gazetta's other private files, so a target served only by it can set `publicStorage: false` and keep its history and audit, as the example does. If nginx, Caddy, Apache or a static host reads the target's storage folder directly instead, the audit log and page history under `.gazetta/` are downloadable: block `/.gazetta/` at that server (see [Nginx](#nginx)) or leave it out of the upload, or make the target public (`publicStorage: true`, the default unless the target is an editing folder) so Gazetta keeps no history or audit there. Details: [Where Gazetta keeps its own files, and when they're public](audit.md#where-gazetta-keeps-its-own-files-and-when-theyre-public).

## Docker

```dockerfile
FROM node:22-slim
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .
RUN npx gazetta publish production

EXPOSE 8080
CMD ["npx", "gazetta", "serve", "production", "-p", "8080"]
```

Or with a remote storage target (S3/R2):

```dockerfile
FROM node:22-slim
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 8080
CMD ["npx", "gazetta", "serve", "production", "-p", "8080"]
```

Pass storage credentials as environment variables:

```bash
docker run -p 8080:8080 \
  -e R2_ACCESS_KEY_ID=... \
  -e R2_SECRET_ACCESS_KEY=... \
  my-site
```

## Reverse proxy

### Nginx

```nginx
proxy_cache_path /var/cache/nginx/my-site keys_zone=my_site:10m max_size=1g inactive=1d;

server {
    listen 80;
    server_name mysite.com;

    # Gazetta's own files (audit log, history) are never for visitors
    location ^~ /.gazetta/ {
        return 404;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache my_site;
    }
}
```

With `proxy_cache` set, Nginx caches pages for as long as their `s-maxage` allows; without it, Nginx caches nothing. A publish doesn't clear Nginx's cache, so a republished page shows once its cached copy expires: lower the target's `cache.edge` if pages must update sooner. For HTTPS, add a `listen 443 ssl` server with your certificate (for example from Certbot), or use Caddy, which gets one by itself.

### Behind a CDN

Place any CDN (CloudFront, Fastly, Bunny) in front of your server. The `s-maxage` header tells the CDN how long to cache. The `ETag` header enables conditional requests.

On a `dynamic` target, `s-maxage` is the target's `cache.edge`: 86,400 seconds (24 hours) by default (see [`targets.md`](./targets.md#cache)). After `gazetta publish`, the CDN keeps serving the previous version of a page until its copy expires, up to `cache.edge` seconds. Gazetta purges only Cloudflare's cache (`cache.purge` with `type: 'cloudflare'`), so for another CDN either:

- purge the CDN after `gazetta publish`, for example as the next step in CI, with the CDN's own CLI or API (on Cloudflare, set `cache.purge` instead); or
- lower `cache.edge` for the target, so the CDN refetches sooner (`edge: 0` turns CDN caching off). A page that sets its own `cache.edge` in `page.json` keeps that value, so lower it there too.

`gazetta serve` on a `static` target sends `max-age=0, must-revalidate` for pages, so the CDN revalidates each request and serves the new version after a publish.

## Fly.io

```toml
# fly.toml
app = "my-site"

[build]
  dockerfile = "Dockerfile"

[http_service]
  internal_port = 8080
  force_https = true
```

`[http_service]` already serves ports 80 and 443 with TLS.

```bash
fly deploy
```

## Compared to Cloudflare Workers

| | Self-hosted | Cloudflare Workers |
|---|---|---|
| Runtime | Node.js / Bun | V8 isolate |
| Storage | Any (filesystem, S3, R2, Azure) | R2 only |
| Cache | Reverse proxy / CDN | Cloudflare Cache API |
| Deploy | Docker / systemd / PM2 | `gazetta deploy` |
| Cold start | None (long-running process) | ~1ms (isolate) |
| Cost | Your server | Workers free tier / paid |

Both use the same assembly logic and serve identical HTML.
