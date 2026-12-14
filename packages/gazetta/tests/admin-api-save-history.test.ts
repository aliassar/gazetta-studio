import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { createHistoryProvider } from '../src/history-provider.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { starterTemplatesDir } from './_helpers/starter.js'
import { tempDir } from './_helpers/temp.js'

it('admin saves reuse unchanged hashes independently on each target (#1657)', async ({ onTestFinished }) => {
  const siteDir = tempDir('admin-save-history-' + Date.now())
  onTestFinished(() => rm(siteDir, { recursive: true, force: true }))
  const local = createFilesystemProvider(join(siteDir, 'local'))
  const secondary = createFilesystemProvider(join(siteDir, 'secondary'))
  const targets = {
    local: { storage: local, editable: true, publicStorage: false, environment: 'local' as const },
    secondary: { storage: secondary, editable: true, publicStorage: false },
  }
  const app = createAdminApp({
    source: createSourceContext({
      storage: local,
      siteDir: '',
      projectSiteDir: siteDir,
      manifest: { name: 'site', targets },
      targetName: 'local',
    }),
    siteDir,
    templatesDir: starterTemplatesDir,
    targets: new Map(Object.entries({ local, secondary })),
    targetConfigs: targets,
    disableCacheStatsLogger: true,
  })

  const path = 'pages/home/page.json'
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  for (const [label, { storage }] of Object.entries(targets)) {
    const history = createHistoryProvider({ storage })
    const retained = label + '-only.bin'
    await storage.mkdir('pages/home')
    await storage.writeFile(path, JSON.stringify({ template: 'page-default', content: {}, components: [] }))
    await storage.writeFile(retained, label)
    await history.recordRevision({ operation: 'save', items: new Map([[retained, label]]) })
    const reads = [
      vi.spyOn(storage, 'readBytes'),
      vi.spyOn(storage, 'readFile'),
      vi.spyOn(storage, 'readStream'),
      vi.spyOn(storage, 'readDir'),
    ]

    const uri = '/api/v1/pages/home' + (label === 'local' ? '' : '?target=secondary')
    const content = { title: 'Edited on ' + label }
    const res = await app.request(uri, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    })
    expect(res.status, await res.clone().text()).toBe(200)
    const text = await storage.readFile(path)
    expect(JSON.parse(text).content).toEqual(content)
    const revisions = await history.listRevisions()
    expect(revisions).toHaveLength(2)
    const [saved] = revisions
    expect(saved!.operation).toBe('save')
    expect(saved!.items).toHaveLength(1)
    const [changed] = saved!.items
    expect(changed!.replaceAll('\\', '/')).toBe(path)
    expect((await history.readRevision(saved!.id)).snapshot).toEqual({
      [retained]: digest(label),
      [changed!]: digest(text),
    })
    for (const read of reads) {
      expect(read.mock.calls.filter(([key]) => /[/\\]history[/\\]objects(?:[/\\]|$)/.test(key))).toHaveLength(0)
    }
  }
})
