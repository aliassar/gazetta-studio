/**
 * #1324: docs/self-hosted.md's commands must run unattended on a site with
 * two targets, its example config must keep the editing target and match
 * "How it works" (request-time assembly is `type: 'dynamic'`), and its
 * Nginx, Fly and Docker snippets must not rely on settings that do nothing.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { loadSiteConfig } from '../src/config/loader.js'
import { listEditableTargets } from '../src/targets.js'
import { getType, isPublicStorage } from '../src/types.js'

const here = dirname(fileURLToPath(import.meta.url))
const doc = readFileSync(resolve(here, '../../../docs/self-hosted.md'), 'utf-8')

/** Text from a heading matching `heading` to the next heading of the same or higher level, ignoring `#` lines inside code blocks. */
function section(heading: RegExp): string {
  const lines = doc.split('\n')
  const start = lines.findIndex(l => /^#{2,4} /.test(l) && heading.test(l))
  if (start < 0) throw new Error(`docs/self-hosted.md has no heading matching ${heading}`)
  const level = lines[start].match(/^#+/)![0].length
  let end = start + 1
  let inFence = false
  while (end < lines.length) {
    if (lines[end].startsWith('```')) inFence = !inFence
    const m = !inFence && lines[end].match(/^(#+) /)
    if (m && m[1].length <= level) break
    end++
  }
  return lines.slice(start, end).join('\n')
}

function codeBlocks(text: string, lang: string): string[] {
  return [...text.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map(m => m[1])
}

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('docs/self-hosted.md (#1324)', () => {
  // Loading the doc's config transpiles the package source on first import: about 6 s on a busy CI runner.
  it('step 1 keeps the editable target and adds a private dynamic production target', async () => {
    const [ts] = codeBlocks(section(/Configure a target/), 'ts')
    dir = mkdtempSync(join(here, '.tmp-docs-self-hosted-'))
    writeFileSync(join(dir, 'site.config.ts'), ts.replace(/from 'gazetta'/g, "from '../../src/index.js'"))
    const loaded = await loadSiteConfig(dir)
    expect(loaded).not.toBeNull()
    const targets = loaded!.config.targets
    expect(listEditableTargets(targets)).toContain('local')
    expect(getType(targets.production)).toBe('dynamic')
    expect(isPublicStorage(targets.production)).toBe(false)
  }, 30_000)

  it('names the target in every publish and serve command outside Options', () => {
    const options = section(/^## Options/)
    const rest = doc.replace(options, '')
    const blocks = [...codeBlocks(rest, 'bash'), ...codeBlocks(rest, 'dockerfile')]
    const commands = blocks.flatMap(b => [...b.matchAll(/gazetta"?,?\s+"?(publish|serve)"?(.*)/g)].map(m => m[0]))
    expect(commands.length).toBeGreaterThan(0)
    for (const cmd of commands) expect(cmd, cmd).toMatch(/(publish|serve)"?,?\s+"?production\b/)
  })

  it('says a bare serve asks for a target when there are several', () => {
    expect(section(/^## Options/)).not.toMatch(/first target/)
  })

  it('uses no deprecated npm flags', () => {
    expect(doc).not.toContain('--production')
  })

  it('Nginx section claims proxy caching only with a configured cache', () => {
    const nginx = section(/^### Nginx/)
    if (/cache pages at the proxy/i.test(nginx)) {
      const [conf] = codeBlocks(nginx, 'nginx')
      expect(conf).toContain('proxy_cache_path')
      expect(conf).toMatch(/proxy_cache\s/)
    }
  })

  it('fly.toml has no services.ports next to http_service', () => {
    const [toml] = codeBlocks(section(/^## Fly\.io/), 'toml')
    expect(toml).toContain('[http_service]')
    expect(toml).not.toContain('[[services.ports]]')
  })

  it('compares against `gazetta deploy`, not `wrangler deploy`', () => {
    const table = section(/^## Compared to Cloudflare Workers/)
    expect(table).not.toContain('wrangler deploy')
    expect(table).toContain('`gazetta deploy`')
  })
})
