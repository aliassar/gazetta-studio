/**
 * Cloudflare Workers deploy adapter (Cut 3 of #203).
 *
 * Refactors the hardcoded `gazetta deploy` flow at
 * `cli/index.ts:1230-1314` into a Pattern 1 Provider factory.
 *
 * Operator usage:
 * ```ts
 * import { defineSite, r2Storage, cloudflareWorkersDeploy } from 'gazetta'
 *
 * defineSite({
 *   targets: {
 *     production: {
 *       type: 'dynamic',
 *       storage: r2Storage({...}),
 *       deploy: cloudflareWorkersDeploy({
 *         apiToken: process.env.CLOUDFLARE_API_TOKEN!,
 *         accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
 *         name: 'my-site',
 *         bucket: 'my-site',
 *       }),
 *     },
 *   },
 * })
 * ```
 *
 * # WorkerCapableDeployAdapter
 *
 * Implements the capability extension: `workerRuntimeConfig()`
 * returns the R2 binding metadata `gazetta build` needs.
 *
 * # supports
 *
 * `['dynamic']` in v1 — matches today's `TargetType = 'static' |
 * 'dynamic'` enum where `'dynamic'` plays the ESI role per
 * `getType()` semantics. Widens to `['esi']` when
 * `design-rendering.md` Cut 1 splits the enum into three. Future
 * `dynamic` (CF Workers + Node/Bun origin) deferred to v2.
 *
 * # SOLID
 *
 *   - SRP: adapter owns Cloudflare Workers deploy mechanics only;
 *     pure helpers (renderWranglerToml, renderWorkerEntry) are
 *     unit-testable independently.
 *   - DIP: CLI depends on `WorkerCapableDeployAdapter` interface,
 *     not on this factory directly. Future CF Pages + Functions
 *     adapter substitutes through the same contract.
 */
import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type {
  DeployContext,
  DeployResult,
  ValidateContext,
  WorkerCapableDeployAdapter,
  WorkerRuntimeConfig,
} from './types.js'
import { DeployAuthError, DeployConfigError, DeployTransportError } from './errors.js'
import { getConfigAnchor } from '../providers/factories.js'
import { findMissing, missingMessage, withMissingOptions } from '../providers/missing-options.js'
import { resolveTargetLanguages } from '../target-locales.js'
import type { SiteManifest, TargetConfig } from '../types.js'
import type { Issue } from '../validation/types.js'

const ADAPTER_NAME = 'cloudflare-workers'
const BUCKET_BINDING = 'SITE_BUCKET'
const COMPAT_DATE = '2024-12-01'

export interface CloudflareWorkersDeployOptions {
  /** Cloudflare API token with Workers Scripts:Edit + R2 Read:Bucket permissions. */
  apiToken: string
  /** Cloudflare account ID. */
  accountId: string
  /** Worker name (also used as the workers.dev subdomain). */
  name: string
  /** R2 bucket name the worker reads from at request time. */
  bucket: string
  /**
   * Path to a module whose default export is passed to `createWorker` as
   * `middleware` (`(app) => void`). Relative paths resolve against the
   * folder that holds `site.config.ts`.
   */
  middleware?: string
}

interface WranglerTomlInput {
  name: string
  bucket: string
  siteUrl: string | undefined
}

/**
 * Render the wrangler.toml content. Pure function; unit-testable
 * without mocking fs.
 */
export function renderWranglerToml(input: WranglerTomlInput): string {
  const { name, bucket, siteUrl } = input
  let out =
    `name = "${name}"\n` +
    `main = "index.ts"\n` +
    `compatibility_date = "${COMPAT_DATE}"\n` +
    `workers_dev = true\n` +
    `\n` +
    `[[r2_buckets]]\n` +
    `binding = "${BUCKET_BINDING}"\n` +
    `bucket_name = "${bucket}"\n`

  if (siteUrl) {
    // A Custom Domain covers the whole hostname and needs no zone_name,
    // so a subdomain siteUrl works without knowing its parent zone.
    const hostname = new URL(siteUrl).hostname
    out += `\n[[routes]]\npattern = "${hostname}"\ncustom_domain = true\n`
  }

  return out
}

/** The target's locales embedded in the generated worker entry (#1146). */
export interface WorkerEntryLocales {
  supported: string[]
  default: string
  defaultPrefix: boolean
  /** The site's default language: the one stored as `index.html`. Defaults to `default`. */
  contentLocale?: string
}

/** The target's locales for the worker entry, or undefined when the site has none. */
export function workerEntryLocales(site: SiteManifest, target: TargetConfig): WorkerEntryLocales | undefined {
  const languages = resolveTargetLanguages(site, target)
  if (!languages) return undefined
  return {
    supported: languages.target.supported,
    default: languages.target.default,
    defaultPrefix: languages.target.defaultPrefix,
    contentLocale: languages.contentDefault,
  }
}

/**
 * Render the worker entry-point code. Pure function. The
 * `cloudflare-r2` adapter at `packages/gazetta/src/workers/` provides
 * the actual request-handling logic; the entry is a thin re-export.
 * The target's locales are embedded at deploy time, so a change to them
 * needs a redeploy, like other worker settings.
 */
export function renderWorkerEntry(locales?: WorkerEntryLocales, middlewarePath?: string): string {
  const fields: string[] = []
  if (locales) {
    fields.push(
      `locales: ${JSON.stringify(locales.supported)}`,
      `defaultLocale: ${JSON.stringify(locales.default)}`,
      `defaultPrefix: ${locales.defaultPrefix}`,
    )
    if (locales.contentLocale && locales.contentLocale !== locales.default) {
      fields.push(`contentLocale: ${JSON.stringify(locales.contentLocale)}`)
    }
  }
  let imports = `import { createWorker } from 'gazetta/workers/cloudflare-r2'\n`
  if (middlewarePath) {
    // Wrangler bundles from a temp folder, so the module is imported by
    // absolute path; its own imports then resolve from the site's project.
    imports += `import middleware from ${JSON.stringify(middlewarePath.replace(/\\/g, '/'))}\n`
    fields.push('middleware')
  }
  const options = fields.length > 0 ? `{ ${fields.join(', ')} }` : ''
  return `${imports}export default createWorker(${options})\n`
}

/** The `middleware` option's module path, absolute. Pure function. */
export function resolveMiddlewarePath(path: string, anchor: string | null): string {
  return isAbsolute(path) ? path : anchor ? resolve(anchor, path) : resolve(path)
}

/**
 * Extract the deployed URL from wrangler stdout. Pure function.
 *
 * Wrangler 4.x stdout opens with a telemetry banner URL pointing at
 * github.com/cloudflare/workers-sdk; the actual deploy URL appears
 * later as either:
 *   - `*.workers.dev` — the default subdomain when `workers_dev = true`
 *   - the Custom Domain from `[[routes]]` in wrangler.toml (the
 *     operator's `target.siteUrl` hostname)
 *
 * Strategy: prefer the configured siteUrl when present in stdout
 * (deploys with a custom route surface it as part of the "Published"
 * line); otherwise pick the first `*.workers.dev` URL; fall through
 * to the first non-github URL.
 */
export function extractDeployUrl(stdout: string, siteUrl: string | undefined): string | undefined {
  const urls = stdout.match(/https:\/\/[^\s]+/g) ?? []
  if (urls.length === 0) return undefined

  // Strip trailing punctuation that often follows URLs in logs.
  const clean = (u: string) => u.replace(/[.,;:!?)]+$/, '')

  if (siteUrl) {
    const hit = urls.map(clean).find(u => u.startsWith(siteUrl))
    if (hit) return hit
  }

  const workersDev = urls.map(clean).find(u => /\.workers\.dev/.test(u))
  if (workersDev) return workersDev

  const nonGithub = urls.map(clean).find(u => !u.startsWith('https://github.com/'))
  return nonGithub
}

/**
 * The Wrangler CLI script installed in the site's project: the first
 * `node_modules/wrangler` found walking up from `fromDir`, as Node resolves
 * packages. Undefined when none is installed.
 */
export function findWranglerBin(fromDir: string): string | undefined {
  let dir = resolve(fromDir)
  for (;;) {
    const pkgDir = join(dir, 'node_modules', 'wrangler')
    const pkgFile = join(pkgDir, 'package.json')
    if (existsSync(pkgFile)) {
      const { bin } = JSON.parse(readFileSync(pkgFile, 'utf-8')) as { bin?: string | Record<string, string> }
      const script = typeof bin === 'string' ? bin : bin?.wrangler
      if (script) return join(pkgDir, script)
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export function cloudflareWorkersDeploy(opts: CloudflareWorkersDeployOptions): WorkerCapableDeployAdapter {
  // A missing option fails at execute(), not here, so the config still loads
  // for commands that don't deploy this target (#1185). Bad credentials
  // surface at execute() as DeployAuthError.
  const missing = findMissing([
    {
      option: 'apiToken',
      value: opts.apiToken,
      message: 'cloudflareWorkersDeploy requires `apiToken` (e.g., process.env.CLOUDFLARE_API_TOKEN)',
    },
    {
      option: 'accountId',
      value: opts.accountId,
      message: 'cloudflareWorkersDeploy requires `accountId` (e.g., process.env.CLOUDFLARE_ACCOUNT_ID)',
    },
    {
      option: 'name',
      value: opts.name,
      message: 'cloudflareWorkersDeploy requires `name` — the worker name + workers.dev subdomain',
    },
    {
      option: 'bucket',
      value: opts.bucket,
      message: 'cloudflareWorkersDeploy requires `bucket` — the R2 bucket the worker reads from',
    },
  ])

  const { apiToken, accountId, name: workerName, bucket } = opts
  const anchor = getConfigAnchor()
  const middlewarePath = opts.middleware ? resolveMiddlewarePath(opts.middleware, anchor) : undefined

  return withMissingOptions<WorkerCapableDeployAdapter>(
    {
      name: ADAPTER_NAME,
      // `TargetType` today is `'static' | 'dynamic'`; `'dynamic'` plays
      // the ESI role per current `getType()` semantics. Widens to
      // `['esi']` when design-rendering.md Cut 1 splits the enum.
      supports: ['dynamic'] as const,

      workerRuntimeConfig(): WorkerRuntimeConfig {
        return {
          bucketBinding: BUCKET_BINDING,
          // Routes computed lazily from target.siteUrl at deploy time —
          // not at config-eval. `gazetta build` reads the binding name
          // here; the actual route pattern lands in wrangler.toml at
          // deploy time via renderWranglerToml().
        }
      },

      validate(_ctx: ValidateContext): Issue[] {
        // Missing options are listed by the target-missing-options validator.
        // Reserved for future operator-input validation (e.g., warn when
        // target.siteUrl protocol is `http:`).
        return []
      },

      async execute(ctx: DeployContext): Promise<DeployResult> {
        if (missing.length > 0) throw new DeployConfigError(missingMessage(missing), ADAPTER_NAME)
        const { target, logger, signal } = ctx

        // The deploy runs from a temp folder, so Wrangler is looked up from
        // the site's project, whose lockfile pins it.
        const wranglerBin = findWranglerBin(anchor ?? process.cwd())
        if (!wranglerBin) {
          throw new DeployConfigError(
            'cloudflareWorkersDeploy needs Wrangler installed in your project. Install it: npm i -D wrangler',
            ADAPTER_NAME,
          )
        }

        const tmpDir = join(process.cwd(), '.gazetta-deploy')
        await rm(tmpDir, { recursive: true, force: true })
        await mkdir(tmpDir, { recursive: true })

        try {
          const tomlBody = renderWranglerToml({
            name: workerName,
            bucket,
            siteUrl: target.siteUrl,
          })
          await writeFile(join(tmpDir, 'wrangler.toml'), tomlBody)
          await writeFile(
            join(tmpDir, 'index.ts'),
            renderWorkerEntry(ctx.site ? workerEntryLocales(ctx.site, target) : undefined, middlewarePath),
          )
          await writeFile(
            join(tmpDir, 'package.json'),
            JSON.stringify({ type: 'module', dependencies: { gazetta: '*', hono: '*' } }),
          )

          if (signal.aborted) throw new DeployTransportError('Deploy aborted by signal', ADAPTER_NAME)

          logger.info({ workerName, bucket }, 'Deploying worker to Cloudflare')

          // Resolve the gazetta package install root for --install-links.
          // import.meta.dirname is two levels above (src/deploy/).
          const gazettaRoot = resolve(import.meta.dirname, '../..')
          // Quoted, so a path with spaces stays one argument. Still a shell
          // command: on Windows `npm` is `npm.cmd`, which needs a shell.
          execSync(`npm install --install-links "${gazettaRoot}"`, { cwd: tmpDir, stdio: 'pipe' })

          if (signal.aborted) throw new DeployTransportError('Deploy aborted by signal', ADAPTER_NAME)

          // Wrangler reads CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
          // from env per its own convention; pass through.
          const wranglerOut = execFileSync(process.execPath, [wranglerBin, 'deploy'], {
            cwd: tmpDir,
            stdio: 'pipe',
            env: { ...process.env, CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: accountId },
          }).toString()

          // Wrangler 4.x stdout opens with a telemetry banner pointing at
          // github.com/cloudflare/workers-sdk; the actual deploy URL is
          // either `*.workers.dev` (default subdomain) or the route domain
          // from wrangler.toml. Prefer those over any other URL.
          const url = extractDeployUrl(wranglerOut, target.siteUrl)

          logger.info({ workerName, url }, 'Worker deployed')

          return {
            url,
            details: { wranglerOutput: wranglerOut },
          }
        } catch (err) {
          if (err instanceof DeployTransportError) throw err
          const stderr = (err as { stderr?: Buffer }).stderr?.toString() ?? (err as Error).message
          // Heuristic: wrangler exits with auth-related messages when
          // the token is bad. Distinguish auth vs transport here.
          if (/authentication|unauthorized|invalid token/i.test(stderr)) {
            throw new DeployAuthError(`Cloudflare rejected credentials: ${stderr}`, ADAPTER_NAME)
          }
          throw new DeployTransportError(`Wrangler deploy failed: ${stderr}`, ADAPTER_NAME)
        } finally {
          await rm(tmpDir, { recursive: true, force: true })
        }
      },
    },
    missing,
  )
}
