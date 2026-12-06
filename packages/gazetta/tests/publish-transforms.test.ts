/**
 * A target's `transforms` adapter and `siteUrl` reach the rendered HTML
 * (#1332). The starter's `test-pattern` image is 1200px wide, so the
 * Cloudflare ladder has three rungs (400, 800, 1200).
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { publishToTarget } from '../src/publish-target.js'
import { createPublishSnapshot, type PublishSnapshot } from '../src/publish-snapshot.js'
import { createContentRoot } from '../src/content-root.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { scanTemplates, type TemplateInfo } from '../src/templates-scan.js'
import { cloudflareAdapter } from '../src/transforms/factories.js'
import type { SiteManifest, TargetConfig } from '../src/types.js'
import { memoryStorage, type MemoryStorage } from './_helpers/memory-storage.js'
import { starterManifest, starterProjectRoot, starterTargetDir, starterTemplatesDir } from './_helpers/starter.js'
import './_helpers/load-dompurify.js'

const ORIGIN = 'https://cdn.example.com/assets/test-pattern-2092f9b7.jpg'
const CF = 'https://cdn.example.com/cdn-cgi/image'

describe('publish uses the target transforms adapter (#1332)', { timeout: 30_000 }, () => {
  let manifest: SiteManifest
  let templateInfos: TemplateInfo[]
  let snapshot: PublishSnapshot
  let target: MemoryStorage

  beforeAll(async () => {
    manifest = await starterManifest()
    templateInfos = await scanTemplates(starterTemplatesDir, starterProjectRoot)
    snapshot = await createPublishSnapshot({
      contentRoot: createContentRoot(createFilesystemProvider(starterTargetDir), ''),
      manifest,
      templatesDir: starterTemplatesDir,
    })
  })
  beforeEach(() => {
    target = memoryStorage()
  })

  const publish = (type: 'static' | 'esi', extra: Partial<TargetConfig>) => {
    const targetName = type === 'static' ? 'staging' : 'esi-test'
    const targetConfig = {
      ...manifest.targets![targetName],
      storage: target,
      publicStorage: false,
      ...extra,
    } as TargetConfig
    return publishToTarget({
      targetName,
      targetStorage: target,
      targetConfig,
      snapshot,
      sourceName: 'local',
      siteManifest: { ...manifest, targets: { ...manifest.targets, [targetName]: targetConfig } },
      items: ['pages/asset-demo'],
      itemRefs: [{ kind: 'page', name: 'asset-demo' }],
      templateInfos,
      purgeScope: 'all',
    })
  }

  for (const [type, indexPath] of [
    ['static', 'asset-demo/index.html'],
    ['esi', 'pages/asset-demo/index.html'],
  ] as const) {
    it(`${type}: Cloudflare adapter writes /cdn-cgi/image/ URLs with the target's siteUrl`, async () => {
      const result = await publish(type, {
        siteUrl: 'https://cdn.example.com',
        transforms: cloudflareAdapter({ zone: 'cdn.example.com' }),
      })
      expect(result.run?.failed).not.toBe(true)
      const html = await target.readFile(indexPath)
      expect(html).toContain(`src="${CF}/format=auto/${ORIGIN}"`)
      const srcset = html.match(/srcset="([^"]*)"/)?.[1]
      expect(srcset?.split(', ')).toEqual([
        `${CF}/format=auto,width=400/${ORIGIN} 400w`,
        `${CF}/format=auto,width=800/${ORIGIN} 800w`,
        `${CF}/format=auto,width=1200/${ORIGIN} 1200w`,
      ])
    })

    it(`${type}: without transforms, asset URLs stay root-relative even with a siteUrl`, async () => {
      await publish(type, { siteUrl: 'https://cdn.example.com' })
      const html = await target.readFile(indexPath)
      expect(html).toContain('src="/assets/test-pattern-2092f9b7.jpg"')
      expect(html).not.toContain('cdn.example.com/assets')
    })
  }
})
