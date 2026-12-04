/**
 * #1321: docs/cloudflare.md's setup must work on a site `gazetta init`
 * made. Step 2's config replaced the whole file with a lone `production`
 * target, so every command stopped with "No editable target"; credentials
 * came after the steps that needed them; the CI example ran commands an
 * init site doesn't have (`npm run build`, a `worker/` folder).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { loadSiteConfig } from '../src/config/loader.js'
import { listEditableTargets } from '../src/targets.js'

const here = dirname(fileURLToPath(import.meta.url))
const doc = readFileSync(resolve(here, '../../../docs/cloudflare.md'), 'utf-8')

/** Text from a heading matching `heading` to the next heading of the same or higher level. */
function section(heading: RegExp): string {
  const lines = doc.split('\n')
  const start = lines.findIndex(l => /^#{2,4} /.test(l) && heading.test(l))
  if (start < 0) throw new Error(`docs/cloudflare.md has no heading matching ${heading}`)
  const level = lines[start].match(/^#+/)![0].length
  let end = start + 1
  while (end < lines.length) {
    const m = lines[end].match(/^(#+) /)
    if (m && m[1].length <= level) break
    end++
  }
  return lines.slice(start, end).join('\n')
}

function codeBlock(text: string, lang: string): string {
  const m = text.match(new RegExp('```' + lang + '\\n([\\s\\S]*?)```'))
  if (!m) throw new Error(`no \`\`\`${lang} block`)
  return m[1]
}

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('docs/cloudflare.md setup on an init site (#1321)', () => {
  // Loading the doc's config transpiles the package source on first import, which can pass 5 s on CI.
  it('step 2 keeps an editable target next to production', async () => {
    const ts = codeBlock(section(/site\.config\.ts/), 'ts').replace(/from 'gazetta'/g, "from '../../src/index.js'")
    dir = mkdtempSync(join(here, '.tmp-docs-cloudflare-'))
    writeFileSync(join(dir, 'site.config.ts'), ts)
    const saved = { ...process.env }
    Object.assign(process.env, {
      R2_ACCESS_KEY_ID: 'dummy',
      R2_SECRET_ACCESS_KEY: 'dummy',
      CLOUDFLARE_API_TOKEN: 'dummy',
      CLOUDFLARE_ACCOUNT_ID: 'dummy',
    })
    try {
      const loaded = await loadSiteConfig(dir)
      expect(loaded).not.toBeNull()
      const targets = loaded!.config.targets
      expect(Object.keys(targets)).toEqual(expect.arrayContaining(['local', 'production']))
      expect(listEditableTargets(targets)).toContain('local')
    } finally {
      process.env = saved
    }
  }, 30_000)

  it('explains credentials and wrangler login before the steps that need them', () => {
    const credentials = doc.search(/^### 1\. .*credentials/im)
    const bucket = doc.indexOf('npx wrangler r2 bucket create')
    const config = doc.search(/^### \d+\. .*site\.config\.ts/m)
    expect(credentials).toBeGreaterThan(-1)
    expect(credentials).toBeLessThan(bucket)
    expect(credentials).toBeLessThan(config)
    const login = doc.indexOf('npx wrangler login')
    expect(login).toBeGreaterThan(-1)
    expect(login).toBeLessThan(bucket)
  })

  it('CI example runs the commands an init site has', () => {
    const yaml = codeBlock(section(/GitHub Actions/), 'yaml')
    expect(yaml).not.toContain('worker/')
    expect(yaml).not.toContain('npm run build')
    expect(yaml).toContain('npx gazetta publish production')
    expect(yaml).toContain('npx gazetta deploy production')
    expect(yaml).toContain("'sites/main/**'")
    expect(yaml).not.toContain('sites/my-site')
  })

  it('audit section points to audit.md instead of Workers admin instances', () => {
    const audit = section(/^## Audit log/)
    expect(audit).not.toMatch(/Workers admin instances/)
    expect(audit).toContain('audit.md#where-gazetta-keeps-its-own-files-and-when-theyre-public')
  })
})
