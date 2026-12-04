/**
 * `gazetta deploy` runs the site's own Wrangler, an optional peer
 * dependency, never one `npx` downloads (#1323).
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ execSync: [] as unknown[][], execFileSync: [] as unknown[][] }))

vi.mock('node:child_process', () => ({
  execSync: (...args: unknown[]) => {
    calls.execSync.push(args)
    return Buffer.from('')
  },
  execFileSync: (...args: unknown[]) => {
    calls.execFileSync.push(args)
    return Buffer.from('Deployed https://my-site.acc.workers.dev\n')
  },
}))

import type { TargetConfig } from '../src/types.js'
import type { DeployContext } from '../src/deploy/types.js'
import { cloudflareWorkersDeploy } from '../src/deploy/cloudflare-workers.js'
import { DeployConfigError } from '../src/deploy/errors.js'
import { setConfigAnchor } from '../src/providers/factories.js'

function ctx(): DeployContext {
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

const opts = { apiToken: 'tok', accountId: 'acc', name: 'my-site', bucket: 'my-site' }

let project: string
let cwd: string

beforeEach(async () => {
  calls.execSync.length = 0
  calls.execFileSync.length = 0
  project = await mkdtemp(join(tmpdir(), 'gz-wrangler-'))
  cwd = process.cwd()
  process.chdir(project)
})

afterEach(async () => {
  setConfigAnchor(null)
  process.chdir(cwd)
  await rm(project, { recursive: true, force: true })
})

async function adapterFor(siteDir: string) {
  setConfigAnchor(siteDir)
  try {
    return cloudflareWorkersDeploy(opts)
  } finally {
    setConfigAnchor(null)
  }
}

describe('cloudflareWorkersDeploy() — Wrangler', () => {
  it('fails with the install line and runs nothing when Wrangler is not installed', async () => {
    const siteDir = join(project, 'sites', 'main')
    await mkdir(siteDir, { recursive: true })
    const result = (await adapterFor(siteDir)).execute(ctx())
    await expect(result).rejects.toBeInstanceOf(DeployConfigError)
    await expect(result).rejects.toThrow('npm i -D wrangler')
    expect(calls.execSync).toEqual([])
    expect(calls.execFileSync).toEqual([])
  })

  it("runs the site project's Wrangler binary, not npx", async () => {
    const pkgDir = join(project, 'node_modules', 'wrangler')
    await mkdir(join(pkgDir, 'bin'), { recursive: true })
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'wrangler',
        version: '4.155.0',
        bin: { wrangler: './bin/wrangler.js', wrangler2: './bin/wrangler.js' },
      }),
    )
    await writeFile(join(pkgDir, 'bin', 'wrangler.js'), '')
    const siteDir = join(project, 'sites', 'main')
    await mkdir(siteDir, { recursive: true })

    const result = await (await adapterFor(siteDir)).execute(ctx())

    expect(result.url).toBe('https://my-site.acc.workers.dev')
    for (const [command] of calls.execSync) expect(String(command)).not.toMatch(/wrangler/)
    expect(calls.execFileSync).toHaveLength(1)
    const [file, args, options] = calls.execFileSync[0] as [string, string[], { env: Record<string, string> }]
    expect(file).toBe(process.execPath)
    expect(args).toEqual([join(pkgDir, 'bin', 'wrangler.js'), 'deploy'])
    expect(options.env.CLOUDFLARE_API_TOKEN).toBe('tok')
    expect(options.env.CLOUDFLARE_ACCOUNT_ID).toBe('acc')
  })
})

describe('no npx wrangler in src', () => {
  it('no source file runs `npx wrangler`', async () => {
    const { readdir, readFile } = await import('node:fs/promises')
    const root = join(import.meta.dirname, '..', 'src')
    const files = (await readdir(root, { recursive: true })).filter(f => f.endsWith('.ts'))
    const offenders: string[] = []
    for (const f of files) if (/npx\s+wrangler/.test(await readFile(join(root, f), 'utf-8'))) offenders.push(f)
    expect(offenders).toEqual([])
  })
})
