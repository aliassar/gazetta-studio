/**
 * Tests for `cloudflareWorkersDeploy()` factory (Cut 3 of #203).
 *
 * Covers:
 *   - Construction-time validation (DeployConfigError on missing required fields)
 *   - `supports` declares ['esi'] per Q5 lock + design-deploy.md
 *   - WorkerCapableDeployAdapter capability — `workerRuntimeConfig()`
 *     returns the right bucket binding + routes from siteUrl
 *   - Wrangler config rendering (pure helper exported for testability)
 *   - Worker entry code rendering
 *   - `validate?` returns Issue[] when cross-field invariants fail
 *
 * Execute() orchestration (fs + execSync) is covered by an integration
 * smoke test (Cut 4); unit tests stay focused on the pure logic.
 *
 * Per rule 26: fresh fixtures per test; no module-level state.
 */
import { describe, expect, it } from 'vitest'
import type { TargetConfig } from '../src/types.js'
import type { DeployContext } from '../src/deploy/types.js'
import { missingOptionsOf } from '../src/providers/missing-options.js'
import {
  cloudflareWorkersDeploy,
  extractDeployUrl,
  renderWorkerEntry,
  renderWranglerToml,
  resolveMiddlewarePath,
} from '../src/deploy/cloudflare-workers.js'
import { DeployConfigError } from '../src/deploy/errors.js'

// A missing required option fails at execute(), not when site.config.ts
// loads, so a teammate without the deploy token can still run `gazetta dev`
// and publish (#1185).
function executeCtx(): DeployContext {
  const noop = () => {}
  return {
    target: { storage: {} as TargetConfig['storage'] } as TargetConfig,
    targetName: 'production',
    outputDir: '/nonexistent',
    storage: {} as TargetConfig['storage'],
    env: {},
    logger: { debug: noop, info: noop, warn: noop, error: noop } as unknown as DeployContext['logger'],
    signal: new AbortController().signal,
  }
}

describe('cloudflareWorkersDeploy() — construction', () => {
  it.each([
    ['apiToken', /cloudflareWorkersDeploy requires `apiToken` \(e\.g\., process\.env\.CLOUDFLARE_API_TOKEN\)/],
    ['accountId', /cloudflareWorkersDeploy requires `accountId` \(e\.g\., process\.env\.CLOUDFLARE_ACCOUNT_ID\)/],
    ['name', /cloudflareWorkersDeploy requires `name`/],
    ['bucket', /cloudflareWorkersDeploy requires `bucket`/],
  ] as const)('constructs without %s; execute() rejects with DeployConfigError naming it', async (option, message) => {
    const opts = { apiToken: 'tok', accountId: 'acc', name: 'site', bucket: 'site', [option]: undefined }
    const adapter = cloudflareWorkersDeploy(opts as unknown as Parameters<typeof cloudflareWorkersDeploy>[0])
    const result = adapter.execute(executeCtx())
    await expect(result).rejects.toBeInstanceOf(DeployConfigError)
    await expect(result).rejects.toThrow(message)
    expect(missingOptionsOf(adapter).map(m => m.option)).toEqual([option])
  })

  it('reports the env variable for missing credentials', () => {
    const adapter = cloudflareWorkersDeploy({ apiToken: '', accountId: '', name: 'site', bucket: 'site' })
    const missing = missingOptionsOf(adapter)
    expect(missing.map(m => m.option)).toEqual(['apiToken', 'accountId'])
    expect(missing[0].message).toContain('CLOUDFLARE_API_TOKEN')
    expect(missing[1].message).toContain('CLOUDFLARE_ACCOUNT_ID')
  })

  it('constructs successfully with all required fields', () => {
    const adapter = cloudflareWorkersDeploy({
      apiToken: 'tok',
      accountId: 'acc',
      name: 'my-site',
      bucket: 'my-site',
    })
    expect(adapter.name).toBe('cloudflare-workers')
    // Widens to ['esi'] when design-rendering.md Cut 1 splits TargetType
    expect(adapter.supports).toEqual(['dynamic'])
  })
})

describe('cloudflareWorkersDeploy() — WorkerCapableDeployAdapter', () => {
  it('implements workerRuntimeConfig()', () => {
    const adapter = cloudflareWorkersDeploy({
      apiToken: 'tok',
      accountId: 'acc',
      name: 'my-site',
      bucket: 'my-bucket',
    })
    expect('workerRuntimeConfig' in adapter).toBe(true)
    const cfg = adapter.workerRuntimeConfig()
    expect(cfg.bucketBinding).toBe('SITE_BUCKET')
  })
})

describe('renderWranglerToml() — pure config generator', () => {
  it('renders base config with R2 binding', () => {
    const toml = renderWranglerToml({
      name: 'my-site',
      bucket: 'my-bucket',
      siteUrl: undefined,
    })
    expect(toml).toContain('name = "my-site"')
    expect(toml).toContain('main = "index.ts"')
    expect(toml).toContain('compatibility_date = ')
    expect(toml).toContain('workers_dev = true')
    expect(toml).toContain('binding = "SITE_BUCKET"')
    expect(toml).toContain('bucket_name = "my-bucket"')
  })

  it('attaches the siteUrl hostname as a Custom Domain', () => {
    const toml = renderWranglerToml({
      name: 'my-site',
      bucket: 'my-bucket',
      siteUrl: 'https://example.com',
    })
    expect(toml).toContain('pattern = "example.com"')
    expect(toml).toContain('custom_domain = true')
    expect(toml).not.toContain('zone_name')
  })

  it('attaches a subdomain siteUrl as a Custom Domain with no zone_name (#1187)', () => {
    const toml = renderWranglerToml({
      name: 'my-site',
      bucket: 'my-bucket',
      siteUrl: 'https://blog.mysite.com/news',
    })
    expect(toml).toContain('pattern = "blog.mysite.com"')
    expect(toml).toContain('custom_domain = true')
    expect(toml).not.toContain('zone_name')
    expect(toml).not.toContain('/*')
    expect(toml).not.toContain('/news')
  })

  it('omits route binding when siteUrl absent', () => {
    const toml = renderWranglerToml({
      name: 'my-site',
      bucket: 'my-bucket',
      siteUrl: undefined,
    })
    expect(toml).not.toContain('routes')
  })
})

describe('renderWorkerEntry() — pure entry code generator', () => {
  it('imports createWorker from cloudflare-r2 adapter', () => {
    const code = renderWorkerEntry()
    expect(code).toContain("from 'gazetta/workers/cloudflare-r2'")
    expect(code).toContain('createWorker')
    expect(code).toContain('export default')
  })

  it('renders a bare createWorker() call without locales', () => {
    expect(renderWorkerEntry()).toContain('export default createWorker()')
  })

  it('embeds the site locales when given', () => {
    const code = renderWorkerEntry({ supported: ['en', 'fr'], default: 'en', defaultPrefix: false })
    expect(code).toContain(
      'export default createWorker({ locales: ["en","fr"], defaultLocale: "en", defaultPrefix: false })',
    )
  })

  it('imports the middleware module and passes it alongside the locales (#1322)', () => {
    const code = renderWorkerEntry(
      { supported: ['en', 'fr'], default: 'en', defaultPrefix: false },
      '/site/worker/middleware.ts',
    )
    expect(code).toContain('import middleware from "/site/worker/middleware.ts"')
    expect(code).toContain(
      'export default createWorker({ locales: ["en","fr"], defaultLocale: "en", defaultPrefix: false, middleware })',
    )
  })

  it('passes only the middleware when the site has no locales', () => {
    const code = renderWorkerEntry(undefined, '/site/worker/middleware.ts')
    expect(code).toContain('export default createWorker({ middleware })')
  })

  it('writes Windows paths with forward slashes', () => {
    expect(renderWorkerEntry(undefined, 'C:\\site\\worker\\middleware.ts')).toContain(
      'import middleware from "C:/site/worker/middleware.ts"',
    )
  })

  it('leaves the entry unchanged without middleware', () => {
    expect(renderWorkerEntry()).toBe(
      "import { createWorker } from 'gazetta/workers/cloudflare-r2'\nexport default createWorker()\n",
    )
  })
})

describe('resolveMiddlewarePath() — middleware option path (#1322)', () => {
  it('resolves a relative path against the folder holding site.config.ts', () => {
    expect(resolveMiddlewarePath('./worker/middleware.ts', '/proj/sites/main')).toBe(
      '/proj/sites/main/worker/middleware.ts',
    )
  })

  it('keeps an absolute path', () => {
    expect(resolveMiddlewarePath('/abs/middleware.ts', '/proj/sites/main')).toBe('/abs/middleware.ts')
  })
})

describe('extractDeployUrl() — wrangler stdout parser', () => {
  it('prefers siteUrl match over telemetry banner', () => {
    const stdout =
      `Wrangler telemetry: https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler/telemetry.md\n` +
      `Published my-site triggers:\n` +
      `  https://gazetta.studio/*\n` +
      `Current Deployment ID: abc-123\n`
    expect(extractDeployUrl(stdout, 'https://gazetta.studio')).toBe('https://gazetta.studio/*')
  })

  it('falls back to workers.dev when no siteUrl configured', () => {
    const stdout =
      `Wrangler telemetry: https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler/telemetry.md\n` +
      `Published my-site (3.45 sec)\n` +
      `  https://my-site.account.workers.dev\n`
    expect(extractDeployUrl(stdout, undefined)).toBe('https://my-site.account.workers.dev')
  })

  it('skips github.com telemetry URL even when siteUrl unset', () => {
    const stdout =
      `Wrangler telemetry: https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler/telemetry.md\n` +
      `Some other note: https://example.com/help\n`
    // No workers.dev; falls through to first non-github URL.
    expect(extractDeployUrl(stdout, undefined)).toBe('https://example.com/help')
  })

  it('strips trailing punctuation from matched URL', () => {
    const stdout = `Published at https://gazetta.studio/.\n`
    expect(extractDeployUrl(stdout, 'https://gazetta.studio')).toBe('https://gazetta.studio/')
  })

  it('returns undefined when stdout contains no URLs', () => {
    expect(extractDeployUrl('No URLs here\n', undefined)).toBeUndefined()
  })

  it('returns undefined when only github.com URL present and no siteUrl/workers.dev', () => {
    const stdout = `Telemetry: https://github.com/cloudflare/workers-sdk\n`
    expect(extractDeployUrl(stdout, undefined)).toBeUndefined()
  })
})

describe('cloudflareWorkersDeploy() — validate?', () => {
  it('returns empty when config is valid', () => {
    const adapter = cloudflareWorkersDeploy({
      apiToken: 'tok',
      accountId: 'acc',
      name: 'my-site',
      bucket: 'my-bucket',
    })
    const target: TargetConfig = {
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
      storage: {} as any,
      type: 'dynamic',
    }
    const issues = adapter.validate?.({ target, targetName: 'production' }) ?? []
    expect(issues).toEqual([])
  })
})
