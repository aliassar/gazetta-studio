import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { starterTemplatesDir } from './_helpers/starter.js'
import { tempDir } from './_helpers/temp.js'

it('restores the original page after the first Admin save and Undo (#2019)', async ({ onTestFinished }) => {
  // A Windows filesystem resolves both slash styles to the same file, unlike memoryStorage.
  const dir = tempDir(`admin-history-undo-${Date.now()}`)
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const storage = createFilesystemProvider(dir)
  const targetConfigs = { local: { storage, editable: true, publicStorage: false } }
  const manifest = { name: 'site', targets: targetConfigs }
  const app = createAdminApp({
    source: createSourceContext({ storage, siteDir: '', projectSiteDir: dir, manifest, targetName: 'local' }),
    siteDir: dir,
    templatesDir: starterTemplatesDir,
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
  })
  const path = 'pages/home/page.json'
  const before = JSON.stringify({ template: 'page-default', content: { title: 'Before' }, components: [] }) + '\n'
  await storage.mkdir('pages/home')
  await storage.writeFile(path, before)

  const saved = await app.request('/api/v1/pages/home', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: { title: 'After' } }),
  })
  expect(saved.status, await saved.clone().text()).toBe(200)
  expect(JSON.parse(await storage.readFile(path)).content.title).toBe('After')

  const undo = await app.request('/api/v1/history/undo?target=local', { method: 'POST' })
  expect(undo.status, await undo.clone().text()).toBe(200)
  const reloaded = await app.request('/api/v1/pages/home')
  expect(reloaded.status, await reloaded.clone().text()).toBe(200)
  expect(await storage.readFile(path)).toBe(before)
})
