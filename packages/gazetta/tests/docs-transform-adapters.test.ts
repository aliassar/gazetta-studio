/**
 * #1336: docs/transform-adapters.md must describe what ships. Its config
 * snippets called `r2Storage({ bucket })`, which fails without the other
 * required options; it named a `gazetta assets reindex --generate-variants`
 * flag that doesn't exist; it said the Cloudflare adapter stores one byte
 * set, though uploads always write the sharp ladder; it listed animated
 * WebP and AVIF, which can't be uploaded; and it pointed readers at the
 * internal design doc.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { loadSiteConfig } from '../src/config/loader.js'
import { missingOptionsOf } from '../src/providers/missing-options.js'

const here = dirname(fileURLToPath(import.meta.url))
const doc = readFileSync(resolve(here, '../../../docs/transform-adapters.md'), 'utf-8')

/** `ts` blocks that are a whole `site.config.ts`. */
const siteConfigs = [...doc.matchAll(/```ts\n([\s\S]*?)```/g)]
  .map(m => m[1])
  .filter(code => /export default defineSite\(/.test(code))

/** Text from a heading matching `heading` to the next heading of the same or higher level. */
function section(heading: RegExp): string {
  const lines = doc.split('\n')
  const start = lines.findIndex(l => /^#{2,4} /.test(l) && heading.test(l))
  if (start < 0) throw new Error(`docs/transform-adapters.md has no heading matching ${heading}`)
  const level = lines[start].match(/^#+/)![0].length
  let end = start + 1
  while (end < lines.length) {
    const m = lines[end].match(/^(#+) /)
    if (m && m[1].length <= level) break
    end++
  }
  return lines.slice(start, end).join('\n')
}

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('docs/transform-adapters.md (#1336)', () => {
  it('has complete site.config.ts snippets', () => {
    expect(siteConfigs.length).toBeGreaterThanOrEqual(3)
  })

  it.each(siteConfigs.map((code, i) => [i, code] as const))(
    'site.config.ts snippet %i loads with its env vars set',
    async (_i, code) => {
      dir = mkdtempSync(join(here, '.tmp-docs-transforms-'))
      writeFileSync(join(dir, 'site.config.ts'), code.replace(/from 'gazetta'/g, "from '../../src/index.js'"))
      const saved = { ...process.env }
      Object.assign(process.env, {
        R2_ACCOUNT_ID: 'dummy',
        R2_ACCESS_KEY_ID: 'dummy',
        R2_SECRET_ACCESS_KEY: 'dummy',
      })
      try {
        const loaded = await loadSiteConfig(dir)
        expect(loaded).not.toBeNull()
        // A factory called without a required option returns a provider that throws on first use.
        for (const target of Object.values(loaded!.config.targets)) expect(missingOptionsOf(target.storage)).toEqual([])
      } finally {
        process.env = saved
      }
    },
    30_000,
  )

  it('names only `gazetta assets` subcommands that exist, with no flags they lack', () => {
    const usage = readFileSync(join(here, '../src/cli/assets-cli.ts'), 'utf-8')
    for (const m of doc.matchAll(/gazetta\s+assets\s+(\w+)([^`\n]*)/g)) {
      expect(usage).toContain(`'${m[1]}`)
      for (const flag of m[2].matchAll(/--[a-z-]+/g)) expect(usage).toContain(flag[0])
    }
  })

  it('does not claim the Cloudflare adapter stores less: uploads always write the sharp ladder', () => {
    expect(doc).not.toMatch(/one byte set/i)
    expect(doc).not.toMatch(/\|\s*1× per image/)
  })

  it('lists only uploadable formats among those whose variants are skipped', () => {
    expect(section(/When variants are skipped/)).not.toMatch(/WebP|AVIF/)
  })

  it('does not send readers to the internal design docs', () => {
    expect(doc).not.toMatch(/\.claude\/rules/)
  })

  it('shows exported types only in the adapter interface', () => {
    expect(doc).not.toMatch(/selector: Selector\b/)
  })
})
