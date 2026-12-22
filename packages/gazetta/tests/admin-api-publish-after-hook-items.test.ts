/**
 * afterPublish's `itemsPublished` / `itemsFailed` describe what each target
 * actually received: the requested items plus the dependents the publish
 * expanded them to (#1378), with only the items that failed on that target
 * listed as failed.
 */
import { describe, expect, it } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { HookRegistry } from '../src/hooks/index.js'
import type { PublishHookResult } from '../src/hooks/index.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'

const ROUTES = ['/api/v1/publish', '/api/v1/publish/stream'] as const

function build(seed: Record<string, string>) {
  const source = memoryStorage()
  source.seed(seed)
  const target = memoryStorage()
  const after: PublishHookResult[] = []
  const hooks = new HookRegistry()
  hooks.register(
    'afterPublish',
    async (_target, result) => {
      after.push(result)
    },
    { name: 'record' },
  )
  hooks.seal()
  const targetConfigs = {
    local: { storage: source, type: 'esi' as const, environment: 'local' as const, editable: true },
    staging: { storage: target, type: 'static' as const, environment: 'staging' as const, publicStorage: false },
  }
  const app = createAdminApp({
    source: createSourceContext({
      storage: source,
      siteDir: '',
      projectSiteDir: '/test-project',
      manifest: { name: 'test-site', targets: targetConfigs },
    }),
    siteDir: '/test-project',
    templatesDir: starterTemplatesDir,
    targets: new Map([
      ['local', source],
      ['staging', target],
    ]),
    targetConfigs,
    disableCacheStatsLogger: true,
    hooks,
  })
  return { app, after }
}

async function publish(app: ReturnType<typeof build>['app'], route: string, items: string[]) {
  const res = await app.request(route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items, targets: ['staging'] }),
  })
  await res.text()
}

const page = (components: unknown[]) =>
  JSON.stringify({ template: 'page-default', content: { title: 'T' }, components })

// Each publish loads the starter's templates; the first one in a run is slow.
describe('afterPublish lists what each target received', { timeout: 20_000 }, () => {
  it.each(ROUTES)('%s: a fragment published to a static target lists the pages that bake it', async route => {
    const { app, after } = build({
      'fragments/header/fragment.json': JSON.stringify({ template: 'header-layout' }),
      'pages/home/page.json': page(['@header']),
      'pages/about/page.json': page(['@header']),
      'pages/other/page.json': page([]),
    })
    await publish(app, route, ['fragments/header'])
    expect(after).toHaveLength(1)
    expect(after[0].itemsPublished.map(i => i.path).sort()).toEqual(['fragments/header', 'pages/about', 'pages/home'])
    expect(after[0].itemsFailed).toEqual([])
  })

  it.each(ROUTES)('%s: an item that fails on the target is the only one listed as failed', async route => {
    const { app, after } = build({
      'pages/home/page.json': page([]),
      'pages/broken/page.json': JSON.stringify({ template: 'no-such-template' }),
    })
    await publish(app, route, ['pages/home', 'pages/broken'])
    expect(after).toHaveLength(1)
    expect(after[0].itemsPublished.map(i => i.path)).toEqual(['pages/home'])
    expect(after[0].itemsFailed.map(f => f.item.path)).toEqual(['pages/broken'])
    expect(after[0].itemsFailed[0].reason).toContain('no-such-template')
  })
})
