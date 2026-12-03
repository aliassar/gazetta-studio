/**
 * #1319: docs/deploy.md is a user reference. It links cloudflare.md's token
 * table instead of keeping its own (too short) permission list, describes only
 * adapters that exist, and every command runs as written in an `init` project.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const docsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs')
const read = (name: string) => readFileSync(resolve(docsDir, name), 'utf8')
const deploy = read('deploy.md')

function bashLines(text: string): string[] {
  return [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap(m =>
    m[1]
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean),
  )
}

describe('docs/deploy.md (#1319)', () => {
  it('keeps no token permission list of its own; deploy.md and getting-started.md link cloudflare.md', () => {
    for (const name of ['deploy.md', 'getting-started.md']) {
      expect(read(name), name).not.toMatch(/Workers Scripts/)
    }
    expect(deploy).toMatch(/\(cloudflare\.md#worker-deploy-token-for-gazetta-deploy\)/)
  })

  it('uses one variable for the Cloudflare account ID', () => {
    expect(deploy).not.toMatch(/R2_ACCOUNT_ID/)
  })

  it('runs gazetta through npx in every command', () => {
    const bare = bashLines(deploy).filter(l => /^gazetta\b/.test(l))
    expect(bare).toEqual([])
  })

  it('names the Render CLI command that exists', () => {
    expect(deploy).not.toMatch(/\brender deploy\b(?!s)/)
    expect(deploy).toMatch(/render deploys create/)
  })

  it('describes no adapter that does not exist', () => {
    expect(deploy).not.toMatch(/git branch/)
    expect(deploy).not.toMatch(/after the contract lands/)
  })

  it('has no cut-number wording and no links to contributor design docs', () => {
    expect(deploy).not.toMatch(/\bCut \d/)
    expect(deploy).not.toMatch(/\.claude\/rules/)
    expect(deploy).not.toMatch(/Migrating from `target\.worker`/)
  })
})
