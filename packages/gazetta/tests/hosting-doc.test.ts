/**
 * `.claude/rules/hosting.md` is what agents and contributors read when
 * choosing a platform. These checks pin the platform facts corrected in
 * #1327, so a stale copy of an older table can't bring them back.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const doc = readFileSync(fileURLToPath(new URL('../../../.claude/rules/hosting.md', import.meta.url)), 'utf8')

const rowsFor = (platform: string) => doc.split('\n').filter(line => line.startsWith(`| **${platform}**`))

describe('hosting.md platform facts (#1327)', () => {
  it.each(['Fly.io', 'Railway'])('%s is not described as unable to scale to zero', platform => {
    const rows = rowsFor(platform)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row).not.toMatch(/\|\s*No(\s*\(min 1 machine\))?\s*\|/)
      expect(row).not.toMatch(/no scale-to-zero/i)
    }
  })

  it('does not list Cloudflare Pages + Functions as a future path', () => {
    for (const row of rowsFor('Cloudflare Pages + Functions')) {
      expect(row).not.toMatch(/\|\s*Future/)
    }
  })

  it('does not pair Cloud Run with GCS, which has no storage provider', () => {
    const gcsLines = doc.split('\n').filter(line => /\bGCS\b/.test(line))
    expect(gcsLines.length).toBeGreaterThan(0)
    for (const line of gcsLines) expect(line).toMatch(/no GCS/i)
  })
})
