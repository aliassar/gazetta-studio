/**
 * #1367 — a failed audit write is logged. The save still succeeds
 * (audit fails open, design-audit.md), and one structured log line names
 * the provider and the failure without the event's contents
 * (design-logging.md, failure-log payload exclusion).
 *
 * Per rule 26: every test builds a fresh `memoryStorage()` + app.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { memoryStorage } from './_helpers/memory-storage.js'

function setup() {
  const storage = memoryStorage()
  storage.seed({
    'pages/home/page.json': JSON.stringify({ template: 'page-default', content: { title: 'Home' }, components: [] }),
  })
  const writeFile = storage.writeFile.bind(storage)
  storage.writeFile = async (path: string, content: string) => {
    if (path.includes('.gazetta/audit')) throw new Error('disk full')
    return writeFile(path, content)
  }
  const targetConfigs = {
    local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true },
  }
  const source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: { name: 'test-site', targets: targetConfigs },
  })
  const app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: '/test-project/templates',
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
    disableAuditRetentionPruner: true,
    validators: createValidatorRegistry([]),
  })
  return { app, storage }
}

function auditFailureLines(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
  return spy.mock.calls
    .map(args => {
      try {
        return JSON.parse(String(args[0])) as Record<string, unknown>
      } catch {
        return null
      }
    })
    .filter((e): e is Record<string, unknown> => e !== null && e.module === 'admin-api.audit')
}

afterEach(() => vi.restoreAllMocks())

describe('a failed audit write is logged (#1367)', () => {
  it('the save succeeds and one structured line names the provider, without the event', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app } = setup()
    const res = await app.request('/api/v1/pages/home', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-123' },
      body: JSON.stringify({ content: { title: 'Secret title' } }),
    })
    expect(res.status).toBe(200)

    const lines = auditFailureLines(errorSpy)
    expect(lines).toHaveLength(1)
    const [line] = lines
    expect(line.level).toBe('error')
    expect(line.provider).toBe('history')
    expect(line.category).toBe('transport')
    expect(line.reason).toContain('disk full')
    expect(line.requestId).toBe('req-123')
    expect(typeof line.timestamp).toBe('string')
    const raw = JSON.stringify(line)
    expect(raw).not.toContain('Secret title')
    expect(raw).not.toContain('"actor"')
    expect(raw).not.toContain('"scope"')
  })

  it('leaves requestId out when the request sent none', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app } = setup()
    const res = await app.request('/api/v1/pages/home', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: { title: 'Changed' } }),
    })
    expect(res.status).toBe(200)
    const lines = auditFailureLines(errorSpy)
    expect(lines).toHaveLength(1)
    expect('requestId' in lines[0]).toBe(false)
  })
})
