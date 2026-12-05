/**
 * #1325: docs/runtime-capabilities.md describes only setups a site can
 * configure: matrix rows use real target types and deploy adapters, and the
 * advice names no deleted `worker:` field or unbuilt adapter.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cloudflareWorkersDeploy } from '../src/deploy/cloudflare-workers.js'

const doc = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs/runtime-capabilities.md'),
  'utf8',
)

const TARGET_TYPES = ['static', 'dynamic']

function matrixRows(): string[] {
  const section = doc.split('## Per-target matrix')[1].split('\n## ')[0]
  return section
    .split('\n')
    .filter(l => l.startsWith('|'))
    .slice(2)
    .map(l => l.split('|')[1].trim())
}

describe('docs/runtime-capabilities.md (#1325)', () => {
  it('names a real target type in every matrix row', () => {
    const rows = matrixRows()
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      const type = row.match(/`([^`]+)`/)?.[1]
      expect(TARGET_TYPES, row).toContain(type)
    }
  })

  it('pairs the Cloudflare Worker only with a target type its adapter supports', () => {
    const supports: readonly string[] = cloudflareWorkersDeploy({
      apiToken: 't',
      accountId: 'a',
      name: 'n',
      bucket: 'b',
    }).supports
    for (const row of matrixRows().filter(r => /Cloudflare Worker/.test(r))) {
      const type = row.match(/`([^`]+)`/)?.[1] ?? ''
      expect(supports, row).toContain(type)
    }
  })

  it('mentions no deleted worker: field and no Deno Deploy adapter', () => {
    expect(doc).not.toMatch(/`worker:`/)
    expect(doc).not.toMatch(/Deno Deploy/)
  })

  it('does not pair Cloudflare Pages redirects with R2 storage', () => {
    const example = doc.match(/```ts\n([\s\S]*?)```/)?.[1] ?? ''
    expect(example).not.toMatch(/r2Storage/)
  })
})
