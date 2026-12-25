/**
 * `gazetta dev` at an archived page's route (#2069): 301 to the alias, or
 * 410 without one, as the served site answers. The server test spawns the
 * dev server against a temp copy of the starter site; the rest call the
 * helper the dev handlers share.
 *
 * Slow: one long-lived subprocess.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { devArchiveResponse } from '../src/cli/dev-archive.js'
import type { Site } from '../src/site-loader.js'
import type { SiteManifest } from '../src/types.js'
import { freePort } from './_helpers/port.js'
import { tempDir } from './_helpers/temp.js'

function siteWith(pages: Record<string, object>, locales?: SiteManifest['locales']): Site {
  return { manifest: { name: 'test', locales }, pages: new Map(Object.entries(pages)) } as unknown as Site
}

describe('devArchiveResponse', () => {
  it('is null for a live page and for one that does not exist', () => {
    const site = siteWith({ about: { template: 'page-default' } })
    expect(devArchiveResponse(site, 'about')).toBeNull()
    expect(devArchiveResponse(site, 'nope')).toBeNull()
  })

  it('is not cached, so a restored page shows at once', () => {
    const site = siteWith({ old: { archived: true, aliasOf: 'about' }, gone: { archived: true } })
    expect(devArchiveResponse(site, 'old')!.headers.get('cache-control')).toBe('no-store')
    expect(devArchiveResponse(site, 'gone')!.headers.get('cache-control')).toBe('no-store')
  })

  it("fills the alias's dynamic segment with the request's value, encoded once", () => {
    const site = siteWith({ 'news/[slug]': { archived: true, aliasOf: 'blog/[slug]' } })
    const res = devArchiveResponse(site, 'news/[slug]', undefined, { slug: 'a/b é' })!
    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe('/blog/a%2Fb%20%C3%A9')
  })

  it('sends the default language to the unprefixed route dev serves, even with defaultPrefix', () => {
    const site = siteWith(
      { old: { archived: true, aliasOf: 'about' } },
      { default: 'en', supported: ['en', 'fr'], defaultPrefix: true },
    )
    expect(devArchiveResponse(site, 'old')!.headers.get('location')).toBe('/about')
    expect(devArchiveResponse(site, 'old', 'fr')!.headers.get('location')).toBe('/fr/about')
  })
})

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const cliPath = resolve(repoRoot, 'packages/gazetta/src/cli/index.ts')
const tsxBin = resolve(repoRoot, 'node_modules/.bin/tsx')

let child: ChildProcess | null = null
let projectDir: string | null = null

afterEach(async () => {
  if (child) {
    child.kill('SIGTERM')
    await new Promise(r => child!.once('close', r))
    child = null
  }
  if (projectDir) {
    await rm(projectDir, { recursive: true, force: true })
    projectDir = null
  }
})

async function writePage(name: string, manifest: object, file = 'page.json'): Promise<void> {
  const dir = resolve(projectDir!, 'sites/main/targets/local/pages', name)
  await mkdir(dir, { recursive: true })
  await writeFile(resolve(dir, file), JSON.stringify(manifest))
}

async function waitUntilUp(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const up = await fetch(url).then(
      r => r.status === 200,
      () => false,
    )
    if (up) return
    await new Promise(r => setTimeout(r, 400))
  }
  throw new Error(`${url} not up within ${timeoutMs}ms`)
}

describe('gazetta dev at archived routes', () => {
  it('answers 301 to the alias, or 410 without one, in every language', async () => {
    projectDir = tempDir(`dev-archive-${Date.now()}`)
    await cp(resolve(repoRoot, 'examples/starter'), projectDir, { recursive: true })
    const archived = { archived: true, archivedAt: '2026-12-23T00:00:00.000Z' }
    await writePage('old-about', { ...archived, aliasOf: 'about' })
    // Archiving marks only the default manifest; the French version still has its template.
    await writePage('old-about', { template: 'page-default', components: [] }, 'page.fr.json')
    await writePage('retired', archived)

    const port = await freePort()
    child = spawn(tsxBin, [cliPath, 'dev', '--host', '127.0.0.1', '-p', String(port)], {
      cwd: projectDir,
      env: { ...process.env, CI: 'true' },
      stdio: 'ignore',
    })
    const base = `http://127.0.0.1:${port}`
    await waitUntilUp(`${base}/`, 60_000)
    const answer = async (path: string) => {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' })
      return [res.status, res.headers.get('location')]
    }

    expect(await answer('/old-about')).toEqual([301, '/about'])
    expect(await answer('/fr/old-about')).toEqual([301, '/fr/about'])
    expect(await answer('/ja/old-about')).toEqual([301, '/ja/about'])
    expect(await answer('/retired')).toEqual([410, null])

    // Archived after start: the catch-all handler answers, not a boot route.
    await writePage('late', { ...archived, aliasOf: 'home' })
    expect(await answer('/late')).toEqual([301, '/'])
    expect(await answer('/fr/late')).toEqual([301, '/fr'])

    // An archived 404 page isn't rendered for unknown URLs.
    await writePage('404', archived)
    expect((await answer('/nope'))[0]).toBe(404)
  }, 120_000)
})
