/**
 * #1921 — saving a translation tells the background scanner which language
 * was saved, so Site health re-checks that translation with its own
 * manifest instead of the default-language page.
 *
 * Per rule 26: every test builds a fresh `memoryStorage()` + app.
 */
import { describe, expect, it, vi } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import type { RescanCause, ValidationScanner } from '../src/validation/scanner.js'
import { memoryStorage } from './_helpers/memory-storage.js'

function setup() {
  const storage = memoryStorage()
  storage.seed({
    'pages/home/page.json': JSON.stringify({ template: 'page-default', content: { title: 'Home' }, components: [] }),
    'pages/home/page.fr.json': JSON.stringify({
      template: 'page-default',
      content: { title: 'Accueil' },
      components: [],
    }),
  })
  const targetConfigs = {
    local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true },
  }
  const source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: {
      name: 'test-site',
      targets: targetConfigs,
      locales: { default: 'en', supported: ['en', 'fr'] },
    },
  })
  const rescans: RescanCause[] = []
  const scanner = {
    scanAll: vi.fn().mockResolvedValue(undefined),
    rescan: vi.fn(async (cause: RescanCause) => {
      rescans.push(cause)
    }),
    getIssues: vi.fn().mockReturnValue([]),
    subscribe: vi.fn().mockReturnValue(() => {}),
  } as unknown as ValidationScanner
  const app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: '/test-project/templates',
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
    validators: createValidatorRegistry([]),
    validationScanner: scanner,
  })
  return { app, rescans }
}

async function save(app: ReturnType<typeof setup>['app'], url: string) {
  return app.request(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: { title: 'Changed' } }),
  })
}

describe('a page save tells the scanner its language (#1921)', () => {
  it('a translation save rescans that translation', async () => {
    const { app, rescans } = setup()
    expect((await save(app, '/api/v1/pages/home?locale=fr')).status).toBe(200)
    expect(rescans).toHaveLength(1)
    expect(rescans[0]).toMatchObject({ kind: 'manifest', item: { kind: 'page', name: 'home', locale: 'fr' } })
    expect((rescans[0] as Extract<RescanCause, { kind: 'manifest' }>).item.itemPath).toMatch(/page\.fr\.json$/)
  })

  it('a default-language save rescans the page with no locale', async () => {
    const { app, rescans } = setup()
    expect((await save(app, '/api/v1/pages/home')).status).toBe(200)
    expect(rescans).toHaveLength(1)
    const cause = rescans[0] as Extract<RescanCause, { kind: 'manifest' }>
    expect(cause.item).toMatchObject({ kind: 'page', name: 'home' })
    expect(cause.item.locale).toBeUndefined()
  })
})
