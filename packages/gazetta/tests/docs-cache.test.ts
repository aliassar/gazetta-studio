/**
 * #1371: docs/cache.md describes the admin cache as the code builds it:
 * real cache keys, the admin's mount path for the monitoring routes, the
 * commands that actually run the admin, and what plugin authors need.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const doc = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs/cache.md'), 'utf8')

describe('docs/cache.md (#1371)', () => {
  it('has one H1, on line 1, and names the memoryCache() factory', () => {
    const lines = doc.split('\n')
    expect(lines[0]).toMatch(/^# Admin cache$/)
    expect(lines.filter(l => /^# /.test(l))).toHaveLength(1)
    expect(doc).not.toContain('MemoryCache()')
  })

  it('names every key the admin cache holds, as the code builds it', () => {
    for (const key of [
      '`pages:summary:target:<target>`',
      '`fragments:summary:target:<target>`',
      '`validation:<kind>:<item>:<hash>`',
      '`render-for-analysis:page:<name>:<locale>:<theme>:<hash>`',
    ]) {
      expect(doc).toContain(key)
    }
    expect(doc).not.toMatch(/`pages:summary`/)
  })

  it('gives the monitoring routes under the /admin mount and their capability', () => {
    expect(doc).toContain('/admin/api/v1/system/cache/stats')
    expect(doc).toContain('/admin/api/v1/system/cache/invalidations')
    expect(doc.match(/(?<!\/admin)\/api\/v1\/system/g)).toBeNull()
    expect(doc).toContain('configure:site')
  })

  it('names the commands that run the admin, not gazetta serve', () => {
    expect(doc).not.toContain('gazetta serve')
    expect(doc).toContain('gazetta admin')
    expect(doc).toContain('docs.cloud.google.com/run/docs/configuring/session-affinity')
  })

  it('tells plugin authors to install vitest and keep subscribe handlers synchronous', () => {
    expect(doc).toMatch(/npm install --save-dev vitest/)
    expect(doc).toMatch(/synchronous/)
  })
})
