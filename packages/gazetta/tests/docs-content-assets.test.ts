/**
 * #1376: docs/content-assets.md is the content author's guide, and the AI
 * alt-text setup operators need lives in docs/ai-alt-text.md. These checks
 * pin what the two docs say against the code they describe.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ALLOWED_MIMES } from '../src/assets/validate.js'
import { loadSiteConfig } from '../src/config/loader.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const read = (path: string) => readFileSync(join(repo, path), 'utf-8')
const authorDoc = read('docs/content-assets.md')
const aiDocPath = join(repo, 'docs/ai-alt-text.md')
const aiDoc = existsSync(aiDocPath) ? readFileSync(aiDocPath, 'utf-8') : ''

/** `ts` blocks that are a whole `site.config.ts`. */
const siteConfigs = [...aiDoc.matchAll(/```ts\n([\s\S]*?)```/g)]
  .map(m => m[1])
  .filter(code => /export default defineSite\(/.test(code))

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('docs/content-assets.md (#1376)', () => {
  it('leaves operator setup to docs/ai-alt-text.md and links it', () => {
    expect(authorDoc).not.toMatch(/defineSite\(/)
    expect(authorDoc).not.toMatch(/_API_KEY/)
    expect(authorDoc).toContain('(ai-alt-text.md)')
  })

  it('lists every file type uploads accept', () => {
    for (const mime of ALLOWED_MIMES) expect(authorDoc).toContain(`\`${mime}\``)
  })

  it('names no library entry in the target menu', () => {
    expect(authorDoc).not.toMatch(/Active-target menu/i)
  })
})

describe('docs/ai-alt-text.md (#1376)', () => {
  it('exists and is listed in AGENTS.md', () => {
    expect(aiDoc).not.toBe('')
    expect(read('AGENTS.md')).toContain('`docs/ai-alt-text.md`')
  })

  it('shows every environment variable it names being passed to a factory', () => {
    const named = new Set([...aiDoc.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g)].map(m => m[1]))
    expect(named.size).toBeGreaterThan(0)
    for (const name of named) expect(aiDoc).toContain(`process.env.${name}`)
  })

  it('has complete site.config.ts snippets', () => {
    expect(siteConfigs.length).toBeGreaterThanOrEqual(2)
  })

  it.each(siteConfigs.map((code, i) => [i, code] as const))(
    'site.config.ts snippet %i loads with its env vars set',
    async (_i, code) => {
      dir = mkdtempSync(join(here, '.tmp-docs-ai-alt-'))
      writeFileSync(join(dir, 'site.config.ts'), code.replace(/from 'gazetta'/g, "from '../../src/index.js'"))
      const saved = { ...process.env }
      Object.assign(process.env, {
        ANTHROPIC_API_KEY: 'dummy',
        OPENAI_API_KEY: 'dummy',
        OLLAMA_BASE_URL: 'http://localhost:11434',
      })
      try {
        const loaded = await loadSiteConfig(dir)
        expect(loaded).not.toBeNull()
      } finally {
        process.env = saved
      }
    },
    30_000,
  )

  it('is what the starter config and the AI design point to', () => {
    expect(read('examples/starter/sites/main/site.config.ts')).toContain('docs/ai-alt-text.md')
    expect(read('.claude/rules/design-ai.md')).toContain('docs/ai-alt-text.md')
  })
})
