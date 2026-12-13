# Authentication and authorization

Gazetta's admin uses **upstream identity** + **role-based capability gates**. The platform fronting your admin (Cloudflare Access, Azure App Service Easy Auth, AWS ALB + Cognito, Tailscale, oauth2-proxy / Authelia / Caddy `forward_auth`, …) authenticates users; Gazetta reads the verified identity from request headers and matches each route to a capability the user's role grants.

Gazetta does not store passwords, issue JWTs, run OAuth flows, or display login screens. Auth is done before requests reach Gazetta.

## Quick start

The default is `none` — single-author / dev mode. Every request is granted the admin role; no auth is checked.

To opt in to upstream auth, add an `admin.auth` block to your `site.config.ts`:

```ts
import { defineSite, filesystemStorage } from 'gazetta'

export default defineSite({
  name: 'main',
  targets: {
    local: { storage: filesystemStorage(), environment: 'local', editable: true },
  },
  admin: {
    auth: {
      trust: 'cloudflare-access',
      teamDomain: 'acme', // your team domain at https://acme.cloudflareaccess.com
      audience: '4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2', // your application's AUD tag
    },
  },
})
```

## Running the admin

Two commands serve the admin: `gazetta dev` while you develop, and `gazetta admin` in production, after `gazetta build`. Both mount it at `/admin`, so the API is at `/admin/api/v1/...` and previews at `/admin/preview/...`. `gazetta serve` serves the site only: it doesn't mount the admin, and `admin.auth` doesn't apply to it.

Where each command listens, unless `--host <address>` says otherwise:

| Command | `trust` | Listens on |
|---|---|---|
| `gazetta dev` | any | `127.0.0.1` |
| `gazetta admin` | `none` | `127.0.0.1` |
| `gazetta admin` | other | every interface, for the proxy or load balancer in front of it |

With `trust: 'none'` every request gets the admin role, so `--host 0.0.0.0` gives everyone who can reach the port full control of the site.

## Trust modes

Each trust mode tells Gazetta how to extract identity from the upstream layer's request shape.

### `none` (default)

Single-author / dev mode. Every request resolves to the canonical `unknown` principal with the admin role. Ignores all upstream headers — a misconfigured proxy can't leak identity into a `none`-mode deployment.

```ts
admin: { auth: { trust: 'none' } }
```

Or simply omit `admin.auth` entirely.

### `forwarded-user`

Generic reverse-proxy mode: a proxy in front of the admin signs people in and passes who they are in these request headers, which are the only names Gazetta reads:

- `X-Forwarded-User` (required): the user id. It's also the actor id in the audit log and the `id` that `GET /api/v1/me` returns.
- `X-Forwarded-Email` (optional)
- `X-Forwarded-Groups` (optional, comma-separated; read by `roleMapping`, described under Roles and capabilities)

How common proxies send them:

| Proxy | Setup |
|---|---|
| oauth2-proxy (proxy mode) | Sends `X-Forwarded-User`, `X-Forwarded-Email` and `X-Forwarded-Groups` as they are (with `--pass-user-headers`, on by default) |
| Caddy with Authelia | Authelia answers with `Remote-User`, `Remote-Email` and `Remote-Groups`; rename them in Caddy's `forward_auth` block: `copy_headers Remote-User>X-Forwarded-User Remote-Email>X-Forwarded-Email Remote-Groups>X-Forwarded-Groups` |
| traefik ForwardAuth | traefik copies the headers named in `authResponseHeaders` from the auth server's answer and creates none itself, so use an auth server whose answer includes `X-Forwarded-User` (and, if you use them, `X-Forwarded-Email` and `X-Forwarded-Groups`), and list those names in `authResponseHeaders` |

A request that arrives without `X-Forwarded-User` from these names gets `401`.

**`trustedProxies` is required.** The forwarded headers carry no signature; anything that reaches the admin can set them. Gazetta accepts them only on a connection from an address in `trustedProxies`: the proxy's address as the admin's server sees it. Addresses named in headers such as `X-Forwarded-For` don't count. List the proxies that connect to the admin directly; a proxy on the same machine connects from `127.0.0.1` or `::1`, so list those.

A connection from any other address gets `401` on every `/api/*` route except `/api/health`, with or without identity headers. `/api/health` answers `200` from any address, so container health checks can call it directly.

```ts
admin: {
  auth: {
    trust: 'forwarded-user',
    trustedProxies: ['127.0.0.1', '::1', '10.0.0.0/8'], // IPv4 + IPv6 addresses and CIDRs
  },
}
```

For development only:

```ts
admin: {
  auth: {
    trust: 'forwarded-user',
    allowAnyOrigin: true, // explicit opt-out of the trusted-proxy check
  },
}
```

`allowAnyOrigin` turns the check off: anyone who can reach the admin can send `X-Forwarded-User: alice` and act as Alice, with her role. On a shared network (a tailnet, a VPN) that means every member can act as every other, so use `trustedProxies` there.

Without `trustedProxies` AND without `allowAnyOrigin`, admin boot fails — there's no safe default.

### `cloudflare-access`

Cloudflare Zero Trust / Access fronting the admin. Gazetta verifies the JWT in the `Cf-Access-Jwt-Assertion` header, which Cloudflare adds to every request it passes on, against Cloudflare's published JWKS. The `CF_Authorization` cookie is read only as a fallback when the header is missing: Cloudflare doesn't guarantee the cookie is passed.

```ts
admin: {
  auth: {
    trust: 'cloudflare-access',
    teamDomain: 'acme', // your team's subdomain at *.cloudflareaccess.com
    audience: '4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2', // your application's AUD tag
  },
}
```

`audience` is the Access application's AUD tag, a 64-character hex string: copy it from Zero Trust → Access → Applications → your application. It isn't the application's URL; with a URL every request gets `401` (`unexpected "aud" claim value`). It's optional, but set it: it stops a token from another Access application in the same team being accepted here. Cloudflare Access automatic key rotation is handled by `jose`'s `createRemoteJWKSet`.

### `azure-easy-auth`

Azure App Service's built-in authentication ("Easy Auth"). The platform sandboxes the admin and populates `X-MS-CLIENT-PRINCIPAL` with a base64-encoded JSON description of the principal.

```ts
admin: { auth: { trust: 'azure-easy-auth' } }
```

The App Service sandbox is the trust boundary. **Run `gazetta admin` only inside App Service with this trust mode**: without the sandbox, anyone can set the header.

### `aws-cognito`

AWS Application Load Balancer fronting the admin with Cognito user pool authentication. The ALB injects a signed JWT in `x-amzn-oidc-data` against AWS's per-region public keys.

```ts
admin: {
  auth: {
    trust: 'aws-cognito',
    region: 'us-east-1',
    // Required: the load balancer in front of the admin (or a list of them)
    albArn: 'arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/my-admin/50dc6c495c0c9188',
    audience: 'cognito-app-client-id', // optional but recommended
  },
}
```

Every ALB in a region signs with keys from the same endpoint, so Gazetta accepts a token only when its header's `signer` is one of the `albArn` values, as AWS's documentation says to check, and only until the header's `exp`. Downloaded public keys are cached per process in a small LRU (16 keys); an ALB key never changes for a given key id, so eviction only costs a refetch.

### `tailscale`

Tailscale Serve fronting the admin on the same machine. Serve passes tailnet requests to the admin on `localhost` and adds identity headers for the signed-in tailnet user. Funnel requests carry none, so they're anonymous.

```ts
admin: { auth: { trust: 'tailscale' } }
```

The header `Tailscale-User-Login` (e.g., `alice@example.ts.net`) carries the identity. Gazetta accepts it only on a connection from the same machine (`127.0.0.1` or `::1`), which is how Serve connects; identity headers on any other connection get `401`. Run the admin where Serve runs. `gazetta admin` with this trust mode listens on every interface (see [Running the admin](#running-the-admin)), so start it with `--host 127.0.0.1` to keep it reachable only through Serve, as Tailscale recommends; `gazetta dev` listens there already.

Every tailnet user who reaches the admin gets the same role: `defaultRole`, a built-in role or one declared in `roles` (default `editor`). Serve sends no group information, so `roleMapping` isn't supported in this mode and is refused at startup. Use tailnet ACLs to decide who can reach the admin.

```ts
admin: { auth: { trust: 'tailscale', defaultRole: 'viewer' } }
```

## Roles and capabilities

Roles are predefined capability sets. Each authenticated user gets exactly one role.

### Built-in roles

| Role | Capabilities |
|---|---|
| `admin` | `*` (everything) |
| `editor` | `read:*` + `edit:*` + `publish:non-production` + `review:submit` + `publish:request` |
| `viewer` | `read:*` |

Editor explicitly does NOT have `publish:production`, `publish:approve`, `review:approve`, `delete:*` (so no archive, purge or delete), `restore:history` (no undo, rollback or history restore), `read:audit-log` or `configure:site`. `read:*` doesn't grant `read:audit-log`: only `*` or the exact capability does, so neither editors nor viewers can read the audit log. With `publish:request`, an editor's publish to a target that requires approval (`requiresPublishApproval: true`) creates a publish request instead of publishing, production included.

### Capability vocabulary

| Domain | Capabilities |
|---|---|
| Read | `read:pages`, `read:fragments`, `read:assets`, `read:audit-log` |
| Edit | `edit:pages`, `edit:fragments`, `edit:assets`, `edit:locale-variants` (accepted in roles, but not enforced yet: no route checks it, so on its own it allows no saves; [#2013](https://github.com/gazetta-studio/gazetta-studio/issues/2013)) |
| Delete | `delete:pages`, `delete:fragments`, `delete:assets` |
| Archive | `archive:pages`, `archive:fragments` (held by anyone with the matching `delete:*`) |
| Publish | `publish:non-production`, `publish:production`, `publish:request`, `publish:approve` |
| Configure | `configure:site`, `configure:targets` (accepted in roles, but not enforced: no route checks it yet) |
| History | `restore:history` |
| Review | `review:submit`, `review:approve` |
| Wildcards | `read:*`, `edit:*`, `delete:*`, `publish:*`, `review:*`, `*` |

### Custom roles

Operator-defined in `site.config.ts`:

```ts
admin: {
  auth: {
    trust: 'cloudflare-access',
    teamDomain: 'acme',
    roles: {
      translator: {
        capabilities: ['read:pages', 'read:fragments', 'read:assets', 'edit:locale-variants'],
      },
      auditor: {
        capabilities: ['read:*', 'read:audit-log'],
      },
    },
  },
}
```

Custom roles can't redefine built-in role names (`admin`, `editor`, `viewer`): the admin refuses to start, naming the role.

### Group-claim → role mapping

Without `roleMapping`, every signed-in user gets the `editor` role (with `tailscale`, its `defaultRole`). To give people different roles, map the groups your login layer sends to Gazetta roles with `roleMapping`:

```ts
admin: {
  auth: {
    trust: 'forwarded-user',
    trustedProxies: ['10.0.0.5'], // your auth proxy's address
    roleMapping: {
      claim: 'groups',
      map: { admins: 'admin', viewers: 'viewer' },
      defaultRole: 'editor',
    },
  },
}
```

- `claim`: where the user's groups come from. For `cloudflare-access` and `aws-cognito`, the name of the JWT claim holding a list of groups (for example `groups`, or `cognito:groups` for Cognito); for `azure-easy-auth`, the claim type in `X-MS-CLIENT-PRINCIPAL` (commonly `roles`; Azure sends one claim per group). `forwarded-user` always reads the comma-separated `X-Forwarded-Groups` header, so `claim` is only a label there.
- `map`: upstream group name → Gazetta role name, a built-in role or one declared in `roles`. When a user is in several mapped groups, the first entry in `map` that matches wins, so list the most powerful role first.
- `defaultRole` (optional): the role for users in none of the mapped groups. Leave it out, or set it to `null`, to turn those users away with `401`.

A role named in `map` or `defaultRole` that is neither built in nor declared in `roles` stops the admin at startup, with a message naming the role.

`roleMapping` works with `forwarded-user`, `cloudflare-access`, `azure-easy-auth` and `aws-cognito`. `tailscale` refuses it, because Tailscale Serve sends no groups; use its `defaultRole` instead.

## What content can publish

Markdown and rich-text fields are sanitized when pages render, and saving refuses script in plain text fields (see [Formatted text fields](./pages-and-fragments.md#formatted-text-fields)). Both apply to every role: no capability lets anyone publish script or embeds from content. Only templates add script, so reviewing template code is how you control what script a site runs. Publish approval and a Content Security Policy are extra protection, not what keeps script out of content.

After upgrading to a release with this sanitizing, publish everything once: see [After upgrading](./publishing.md#after-upgrading).

## Failure modes

Gazetta answers auth failures, like every admin-API error, as `application/problem+json` (RFC 9457): `type`, `title`, `status`, a human-readable `detail`, and a `code`, plus any extra members listed below.

| Status | Body | When |
|---|---|---|
| `401 UNAUTHENTICATED` | problem with `code: "UNAUTHENTICATED"` + `WWW-Authenticate: Bearer realm="gazetta-admin"` | No identity (forwarded-user with missing header, JWT missing/expired/invalid signature, connection not from an address in `trustedProxies`, Tailscale identity headers not from the same machine) |
| `403 FORBIDDEN` | problem with `code: "FORBIDDEN"`, `missing: [cap]` and `role` | Authenticated principal lacks the capability the route requires |

Authenticated users see what they can't do (the `missing` capability + their `role`). Unauthenticated requests get the generic `WWW-Authenticate` hint pointing back at the upstream layer — Gazetta doesn't issue login challenges itself.

## Per-route capability matrix

API routes live under `/api/v1`, and `GET /api/version` lists the API versions the admin supports. The CLI mounts the admin at `/admin`, so the paths below start with `/admin` there (`/admin/api/v1/pages`, `/admin/preview/home`). Most routes need a capability; `GET /api/v1/me`, `GET /api/health`, `GET /api/version` and the sign-in routes don't. The route → capability mapping:

| Routes | Capability |
|---|---|
| `GET /api/v1/site`, `/api/v1/pages*`, `/api/v1/fragments*`, `/api/v1/templates*`, `/api/v1/fields`, `/api/v1/compare`, `/api/v1/history`, `/api/v1/targets`, `/api/v1/dependents` | `read:pages` (or scoped `read:fragments` / `read:assets`) |
| `GET /api/v1/validation/issues`, and the dev server's `/__validation` stream | `read:pages` |
| `GET` and `POST /preview/*` (outside `/api`) | `read:pages` |
| `POST/PUT /api/v1/pages*`, `/api/v1/fragments*`; `POST /api/v1/saves` (per item) | `edit:pages` / `edit:fragments` |
| `POST /api/v1/pages/:name/unarchive`, `PATCH /api/v1/pages/:name/alias` (and the `/api/v1/fragments/...` equivalents) | `edit:pages` / `edit:fragments` |
| `POST /api/v1/pages/:name/rename`, `/api/v1/fragments/:name/rename` | `edit:pages` / `edit:fragments`; with `keepAlias: false`, also `archive:pages` / `archive:fragments` |
| `POST /api/v1/page-redirects`, `/api/v1/fragment-redirects` | `edit:pages` / `edit:fragments` |
| `POST /api/v1/pages/:name/archive`, `/api/v1/fragments/:name/archive` | `archive:pages` / `archive:fragments` |
| `DELETE /api/v1/pages/:name`, `/api/v1/fragments/:name`; `DELETE /api/v1/pages/:name/purge`, `/api/v1/fragments/:name/purge` | `delete:pages` / `delete:fragments` |
| `GET /api/v1/assets*` | `read:assets` |
| `POST/PATCH /api/v1/assets*` (upload, alt text, rename, replace, suggest alt), `POST` and `DELETE /api/v1/assets/:name/locale-bytes` | `edit:assets` |
| `DELETE /api/v1/assets/:name` | `delete:assets` |
| `POST /api/v1/history/{undo,restore}` | `restore:history` |
| `GET /api/v1/audit` | `read:audit-log` |
| `GET /api/v1/review/{page,fragment}/:name` | `read:pages` / `read:fragments` |
| `POST /api/v1/review/{page,fragment}/:name/{submit,withdraw}` | `review:submit` |
| `POST /api/v1/review/{page,fragment}/:name/{approve,reject}` | `review:approve` |
| `GET /api/v1/runs/:runId` | `read:pages` |
| `POST /api/v1/runs/:runId/revert` | `read:pages`, then `edit:pages` / `edit:fragments` for the items it puts back; items the run created are archived only with `archive:pages` / `archive:fragments`, and listed as skipped otherwise. A token needs no elevation. |
| `POST /api/v1/publish/audit` (the pre-publish check) | `publish:non-production` or `publish:request` |
| `POST /api/v1/publish`, `/api/v1/publish/stream`, `/api/v1/fetch` | `publish:non-production`; publishing to, or fetching into, a target whose `environment` is `production` also needs `publish:production`. For a target that requires publish approval, `POST /api/v1/publish` and `/api/v1/publish/stream` need `publish:request` instead, and create a request: a Gazetta token needs no elevation for it |
| `GET /api/v1/system/cache/*` | `configure:site` |
| `GET /api/v1/me` | (no capability; `401` without a signed-in user. With `trust: 'none'`, every request is the admin, so it answers `200`) |
| `GET /api/health` | (no gate; public, also outside `trustedProxies` and without the `GAZETTA_TOKEN` bearer token, so a lapsed sign-in never makes the admin look offline) |
| `GET /api/version` | (no gate; the exact Gazetta version is included only for a signed-in caller) |
| `/api/v1/auth/*` | (no capability; approving or denying a sign-in needs a signed-in browser, see [Signing in from the command line](#signing-in-from-the-command-line)) |

"No gate" means no capability: with `forwarded-user`, a connection from outside `trustedProxies` still gets `401` on every `/api/*` route except `/api/health`, and with `GAZETTA_TOKEN` set, every `/api/*` route except `/api/health` needs the bearer token (below).

## Signing in from the command line

A command-line client, such as `gz` and the agents that run it, signs in as you with a Gazetta token. You approve each sign-in in your browser.

1. The client starts a sign-in and shows you a code, like `ABCD-EFGH`, and a link to the admin.
2. You open the link in your browser. The page shows the code, the machine name, the IP address and when the sign-in started. Approve it only if you started it yourself: anyone who gets you to approve their code can edit content as you.
3. The client receives a token and keeps a grant to renew it. A token lasts 15 minutes and travels in the `Gazetta-Token` header. A code works once and expires after 10 minutes.

A token has your role's capabilities except publishing, deleting (purge included), undo, rollback and history restore, and approving publish requests. It can archive, and rename while dropping the old name's redirect, if your role can delete: an archived item can be restored. Without an elevation (below), those answer `403` with the code `ELEVATION_REQUIRED` and the `scope` to ask for; if your role can't do them in the admin either, the code is `TOKEN_EDIT_ONLY`. A token that is wrong or expired is refused with `401` (`TOKEN_INVALID`); the request is never treated as coming from your browser instead.

A grant renews tokens for 30 days from the sign-in's approval. After that, renewing answers `401` (`GRANT_EXPIRED`), and the client signs in again. A grant keeps the role you had when you approved it: if your role changes, sign in again.

To end a sign-in, revoke its grant: `DELETE /api/v1/auth/grants/:id`. The client can't get new tokens after that, its elevations end, and the token it holds stops working within 15 minutes.

### Elevations: publishing from the command line

To publish, delete or restore, the client asks for an elevation, and you approve it in your browser the same way as a sign-in.

1. With its token, the client calls `POST /api/v1/auth/elevations` with a scope, `non-production` (every target whose `environment` isn't `production`) or `production`, and shows you a code and a link.
2. The page says what you're allowing, for example "Allow laptop to publish to production, and to publish, delete and restore on other targets, for a short time", with the machine, IP address and start time. Approve it only if you started it yourself. Only the person the client signed in as can approve it, and only if their role still has the capabilities it would use.
3. For the next 15 minutes, that sign-in's tokens can do what your role can do in the admin, on targets in the scope. The window is fixed: using it doesn't extend it. A production elevation covers the other targets too, so publishing to production takes one approval; a non-production elevation doesn't cover production.

The page shows when the elevation ends, with **End now**. The client can also end it with `DELETE /api/v1/auth/elevations/:id`. Ending one takes effect at once on every instance of the admin.

Set the window with `admin.auth.elevationMinutes` (default `15`):

```ts
admin: { auth: { trust: 'cloudflare-access', teamDomain: 'example', audience: '…', elevationMinutes: 10 } }
```

### Turning it on

Command-line sign-in is on when the admin has a signing key. Generate one and give the same value to every instance of the admin as `GAZETTA_SIGNING_KEY`:

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048
```

The value is the whole PEM. Where a host stores environment variables on one line, write the line breaks as `\n`. Without the key, the sign-in routes answer `503` (`CLI_LOGIN_UNAVAILABLE`) and the rest of the admin works as usual. `gazetta dev` generates a key of its own each time it starts.

To change the key, move the old value to `GAZETTA_SIGNING_KEY_PREVIOUS` and set the new one. Tokens signed with the old key keep working until they expire; remove `GAZETTA_SIGNING_KEY_PREVIOUS` after 20 minutes. Grants are kept, so clients don't sign in again.

Grants and elevations live in the editing target's storage, in `.gazetta/auth/`. They hold who signed in and from which machine, never a usable secret. `gazetta state remove` deletes them. If the editing target's storage is public, sign-in stays off.

### Behind each login layer

The client needs a credential the login layer accepts, and one Gazetta can tell apart from your browser. On its own, that credential names nobody: requests that need an identity answer `401` until they also carry a Gazetta token, and it can never approve a sign-in.

#### Cloudflare Access

The client uses a [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) and sends it in the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers.

1. Create a service token in Zero Trust and add a **Service Auth** rule for it to the admin's Access application. Gazetta accepts any service token your policy allows.
2. Give each person one, or share one: set `GAZETTA_CF_ACCESS_CLIENT_ID` and `GAZETTA_CF_ACCESS_CLIENT_SECRET` on the admin, and signed-in people see it on the **Sign in a command line** page (below).
3. Sign in: `gz auth login https://cms.example.com --cf-client-id <id> --cf-client-secret <secret>`, or set `GZ_CF_ACCESS_CLIENT_ID` and `GZ_CF_ACCESS_CLIENT_SECRET`. gz keeps them with the login in your keychain.

Where "can't publish" is enforced: with a service token, Gazetta tells the client apart from your browser, so its token can only edit until you approve an elevation. If an agent signs in with `cloudflared access login` instead, its requests probably carry the same identity as your browser's (not yet checked), and Gazetta can't tell them apart.

#### Azure App Service Easy Auth

gz signs in to Microsoft Entra ID with a device code, as an app registration of its own, and sends the Entra token in `Authorization`; Easy Auth checks it.

1. Register an app for gz: a public client, with **Allow public client flows** on.
2. In the admin's own app registration, expose a scope that users can consent to (for example `user_impersonation`), or add gz's app under **Authorized client applications**.
3. In the App Service's authentication settings, under **Client application requirement**, choose **Allow requests from specific client applications** and add gz's client ID. To keep tokens and issuer in step, set `requestedAccessTokenVersion` to `2` on the admin's app registration, or add `api://<admin app ID>` to **Allowed token audiences**.
4. Tell Gazetta which app is gz, so its requests aren't taken for your browser:

   ```ts
   admin: { auth: { trust: 'azure-easy-auth', cliClientId: '<gz app client ID>' } }
   ```

5. Sign in: `gz auth login https://cms.example.com --entra-tenant <tenant> --entra-client-id <gz app client ID> --entra-scope api://<admin app ID>/user_impersonation`. gz shows a Microsoft code to enter, then the Gazetta code to approve.

Microsoft's guide to these settings: [Configure Microsoft Entra authentication](https://learn.microsoft.com/en-us/azure/app-service/configure-authentication-provider-aad).

Where "can't publish" is enforced: requests from gz's app registration (`cliClientId`) are told apart from your browser, so its token can only edit until you approve an elevation.

#### AWS ALB

The ALB checks Gazetta's own token, sent as `Authorization: Bearer`, with a [JWT validation](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-verify-jwt.html) rule on an HTTPS listener. A code can't be approved behind it, so you create a sign-in in the browser and paste it into gz.

1. Point the rule at the admin's public keys, `https://cms.example.com/admin/api/v1/auth/keys` (they must be reachable from the ALB), with the issuer `gazetta`; to check the audience too, add `aud` = `gazetta-admin` as an additional claim. Tokens are RS256 with 2048-bit keys and carry `iss`, `aud`, `exp`, `nbf` and `iat`.
2. Send requests without a bearer token to your Cognito sign-in rule, and let `POST /admin/api/v1/auth/tokens` through without one: the client renews its token there with its grant.
3. Open **Sign in a command line**, name the machine, and copy the sign-in. It's shown once and recorded in the audit log like an approved code.
4. Sign in: `gz auth login https://cms.example.com --paste`, and paste it.

`GAZETTA_TOKEN` can't be used with `trust: 'aws-cognito'`: the admin refuses to start, because both read the `Authorization` header.

Where "can't publish" is enforced: the client sends only Gazetta's token, never your Cognito session, so it can only edit until you approve an elevation.

#### Tailscale

Nothing more to set up: gz uses the device's own tailnet identity, which [Tailscale Serve](https://tailscale.com/kb/1312/serve) passes to the admin in the same headers as your browser's.

Where "can't publish" is enforced: not by Gazetta. The client's requests arrive with your identity, so Gazetta can't tell them from your browser's, and an agent on that device could publish with your full rights. Only the agent's own judgement and your agent client's settings stop it.

#### Your own machine (`gazetta dev`)

`gazetta dev` runs with `trust: 'none'`: every request gets the admin role, and anything that can reach it, including an agent's shell, can publish. Agents learn from Gazetta's skill which commands to leave to you (see [`gz`](./gz.md#what-agents-leave-to-you)), but nothing enforces that.

### The Sign in a command line page

At `/admin/cli-signin` in your browser, the page shows the `gz auth login` command for this admin, the shared Cloudflare service token if one is set, and behind ALB the form that creates a sign-in to paste. It answers only people signed in to the browser.

### Where "can only edit" is enforced

The approve page refuses requests that carry a Gazetta token, so a token can't approve a sign-in or an elevation, or extend itself. That holds only where Gazetta can tell the client from your browser:

| Login layer | Agents can only edit until you approve an elevation |
|---|---|
| Cloudflare Access with a service token | Yes |
| Cloudflare Access with `cloudflared access login` | Probably not (not yet checked) |
| Azure App Service Easy Auth | Yes |
| AWS ALB | Yes |
| Tailscale | No |
| Your own machine (`gazetta dev`) | No |

Where it says no, only the agent's own judgement and your agent client's settings stop it from publishing.

## Composing with the bearer-token guard

The legacy `GAZETTA_TOKEN` environment variable adds an `Authorization: Bearer <token>` check to every `/api/*` request except `/api/health` (`/api/version` included), before the configured trust mode runs. It doesn't cover `/preview/*` or the dev server's `/__validation` stream. A request has to pass both checks:

- The token carries no identity. With any `trust` mode other than `none`, a request with only the bearer token has no principal and gets `401`, so the token can't give CI or scripts access to an admin behind upstream auth. A request with only the upstream identity gets `401` from the token check.
- The admin's own browser requests don't send the token, so setting `GAZETTA_TOKEN` also locks you out of the admin in the browser. Don't use it for a solo setup you edit in the browser: put the admin behind a login layer, or keep it on `127.0.0.1`.

The token check's `401` is a problem body with `code: "UNAUTHENTICATED"` and no `WWW-Authenticate` header. Use it only for an admin reached through the API alone, with `trust: 'none'`:

```bash
export GAZETTA_TOKEN=$(openssl rand -base64 32)
gazetta admin &
curl -H "Authorization: Bearer $GAZETTA_TOKEN" http://127.0.0.1:3000/admin/api/v1/pages
```

For the command line and agents on hosted admins, use [Gazetta tokens](#signing-in-from-the-command-line) instead.

## Multi-instance correctness

- `Principal` is per-request; nothing is cached cross-request
- `admin.auth` (trust mode, roles, role mapping) is read once when the admin starts; each instance loads it independently
- `cloudflare-access` JWT verification uses `createRemoteJWKSet` which fetches + caches keys per-instance; rotations are picked up by each instance independently. `aws-cognito` fetches ALB keys per key id and caches them in a bounded LRU (no expiry needed; a key never changes for its kid)
- The `trustedProxies` list parses once at boot; per-request matches are O(N) over already-parsed rules

## Operational notes

- **Boot fails fast** on misconfigured `admin.auth`. An invalid trust mode, missing required field (e.g., `cloudflare-access` without `teamDomain`), or missing `trustedProxies`-without-`allowAnyOrigin` for `forwarded-user` throws `AuthConfigurationError` before the admin starts serving.
- **JWT verification fails closed.** If Cloudflare's JWKS endpoint is unreachable, Gazetta returns 401 — does not let unsigned tokens through.
- **Changing `admin.auth` needs a restart.** `gazetta dev` reloads other parts of `site.config.ts` when you save it, but not the auth settings: restart `gazetta dev` or `gazetta admin` after changing them.
- **Logs do not include credentials.** A `401` from the trust mode names why the request was refused (for example an untrusted proxy address or a JWT claim that didn't match) in its body, to whoever sent the request, but never echoes token contents. The `GAZETTA_TOKEN` check's `401` only says `Unauthorized`, whether the token was missing or wrong.
