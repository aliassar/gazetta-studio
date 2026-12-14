/**
 * Write routes that take a new item name (create, rename, redirect) must
 * refuse names that would leave the target folder or can't be encoded
 * in references. Runs through createAdminApp on a filesystem target so
 * the tests can check what was written.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { starterTemplatesDir } from './_helpers/starter.js'
import { tempDir } from './_helpers/temp.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function buildApp() {
  const root = tempDir(`item-name-validation-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  roots.push(root)
  const target = join(root, 'targets', 'local')
  await mkdir(join(target, 'pages', 'home'), { recursive: true })
  await mkdir(join(target, 'fragments', 'header'), { recursive: true })
  await writeFile(
    join(target, 'pages', 'home', 'page.json'),
    JSON.stringify({ template: 'page-default', components: [] }),
  )
  await writeFile(
    join(target, 'fragments', 'header', 'fragment.json'),
    JSON.stringify({ template: 'header-layout', components: [] }),
  )
  const storage = createFilesystemProvider(target)
  const targetConfigs = { local: { storage, type: 'esi' as const, environment: 'local' as const, editable: true } }
  const source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir: '/test-project',
    manifest: { name: 'test-site', targets: targetConfigs },
  })
  const app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: starterTemplatesDir,
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
  })
  return { app, root, target }
}

/** Every file under `root` that isn't inside the target folder. */
async function filesOutside(root: string, target: string): Promise<string[]> {
  const found: string[] = []
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (full === target) continue
      if (entry.isDirectory()) await walk(full)
      else found.push(full.slice(root.length + 1))
    }
  }
  await walk(root)
  return found
}

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

describe('item names on write routes', { timeout: 30000 }, () => {
  it.each([
    ['POST /api/v1/pages', '/api/v1/pages', { name: '../../escaped', template: 'page-default' }],
    ['POST /api/v1/fragments', '/api/v1/fragments', { name: '../../escaped', template: 'header-layout' }],
    ['page rename', '/api/v1/pages/home/rename', { to: '../../escaped', keepAlias: false }],
    ['fragment rename', '/api/v1/fragments/header/rename', { to: '../../escaped', keepAlias: false }],
    ['page redirect from', '/api/v1/page-redirects', { from: '../../escaped', to: 'home' }],
    ['page redirect to', '/api/v1/page-redirects', { from: 'old', to: '../../escaped' }],
    ['fragment redirect from', '/api/v1/fragment-redirects', { from: '../../escaped', to: 'header' }],
  ])('%s refuses a name with .. and writes nothing outside the target', async (_label, path, body) => {
    const { app, root, target } = await buildApp()

    const res = await app.request(path, post(body))

    expect(res.status).toBe(400)
    expect(await filesOutside(root, target)).toEqual([])
  })

  it.each([
    ['page create', '/api/v1/pages', { name: 'v1.2', template: 'page-default' }],
    ['fragment create', '/api/v1/fragments', { name: 'promo.v2', template: 'header-layout' }],
    ['restore without an archive', '/api/v1/pages?onConflict=restore', { name: 'v1.2', template: 'page-default' }],
    ['page rename', '/api/v1/pages/home/rename', { to: 'blog/v1.2' }],
    ['fragment rename', '/api/v1/fragments/header/rename', { to: 'promo.v2' }],
    ['page redirect from', '/api/v1/page-redirects', { from: '/old.v2', to: 'home' }],
    ['page redirect to', '/api/v1/page-redirects', { from: 'old', to: 'home.v2' }],
    ['fragment redirect from', '/api/v1/fragment-redirects', { from: 'old.v2', to: 'header' }],
    ['fragment redirect to', '/api/v1/fragment-redirects', { from: 'old', to: 'header.v2' }],
  ])('%s rejects a dot before writing anything', async (_label, path, body) => {
    const { app, target } = await buildApp()

    const res = await app.request(path, post(body))

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ detail: expect.stringMatching(/dot/i) })
    expect(await readdir(join(target, 'pages'))).toEqual(['home'])
    expect(await readdir(join(target, 'fragments'))).toEqual(['header'])
  })

  it.each([
    ['page', 'page-default'],
    ['fragment', 'header-layout'],
  ])('refuses to keep a dotted %s alias, but can rename without one', async (kind, template) => {
    const { app, target } = await buildApp()
    const dir = join(target, `${kind}s`, 'legacy.v1')
    const manifest = join(dir, `${kind}.json`)
    const original = JSON.stringify({ template })
    await mkdir(dir)
    await writeFile(manifest, original)
    const route = `/api/v1/${kind}s/legacy.v1/rename`

    const res = await app.request(route, post({ to: 'updated' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ detail: expect.stringMatching(/dot/i) })
    expect(await readFile(manifest, 'utf8')).toBe(original)
    expect(await readdir(join(target, `${kind}s`))).not.toContain('updated')

    const retry = await app.request(route, post({ to: 'updated', keepAlias: false }))
    expect(retry.status).toBe(200)
    const archived = JSON.parse(await readFile(manifest, 'utf8'))
    expect(archived.archived).toBe(true)
    expect(archived.aliasOf).toBeUndefined()
    const updated = join(target, `${kind}s`, 'updated', `${kind}.json`)
    expect(JSON.parse(await readFile(updated, 'utf8'))).toMatchObject({ template })
  })

  it('checks dotted aliases pointing at a page before renaming it', async () => {
    const { app, target } = await buildApp()
    const pages = join(target, 'pages')
    const home = join(pages, 'home', 'page.json')
    const original = await readFile(home, 'utf8')
    const alias = join(pages, 'old.v1', 'page.json')
    const archived = JSON.stringify({ template: 'page-default', archived: true, aliasOf: 'home' })
    await mkdir(join(pages, 'old.v1'))
    await writeFile(alias, archived)

    const res = await app.request('/api/v1/pages/home/rename', post({ to: 'updated' }))

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ detail: expect.stringMatching(/old\.v1/) })
    expect(await readFile(home, 'utf8')).toBe(original)
    expect(await readFile(alias, 'utf8')).toBe(archived)
    expect(await readdir(pages)).not.toContain('updated')
  })

  it('rejects a dotted name before writing any of a batch of new items', async () => {
    const { app, target } = await buildApp()
    const req = post({
      items: [
        { kind: 'page', name: 'about', manifest: { template: 'page-default' }, ifNoneMatch: '*' },
        { kind: 'fragment', name: 'promo.v2', manifest: { template: 'header-layout' }, ifNoneMatch: '*' },
      ],
    })

    const res = await app.request('/api/v1/saves', { ...req, headers: { ...req.headers, 'Gazetta-Run': 'r1' } })

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ detail: expect.stringMatching(/dot/i) })
    expect(await readdir(join(target, 'pages'))).toEqual(['home'])
    expect(await readdir(join(target, 'fragments'))).toEqual(['header'])
  })

  async function archiveDottedPage() {
    const { app, target } = await buildApp()
    const dir = join(target, 'pages', 'release.notes')
    const manifest = join(dir, 'page.json')
    await mkdir(dir)
    await writeFile(manifest, JSON.stringify({ template: 'page-default', content: { title: 'Notes' } }))
    const archived = await app.request('/api/v1/pages/release.notes/archive', { method: 'POST' })
    expect(archived.status).toBe(200)
    const original = await readFile(manifest, 'utf8')
    expect(JSON.parse(original).archived).toBe(true)
    const create = (mode: string) =>
      app.request(`/api/v1/pages?onConflict=${mode}`, post({ name: 'release.notes', template: 'page-default' }))
    return { create, manifest, original }
  }

  it('cannot replace or move aside a dotted archive to create a new page', async () => {
    const { create, manifest, original } = await archiveDottedPage()
    for (const mode of ['replace', 'moveAside']) {
      expect((await create(mode)).status).toBe(400)
      expect(await readFile(manifest, 'utf8')).toBe(original)
    }
  })

  it('conflict-restores a dotted page name without touching the sidecar encoding (#1344)', async () => {
    const { create, manifest } = await archiveDottedPage()
    const res = await create('restore')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ resolution: 'restored' })
    const restored = JSON.parse(await readFile(manifest, 'utf8'))
    expect(restored.archived).toBeUndefined()
    expect(restored.content).toEqual({ title: 'Notes' })
  })

  it('still creates nested pages', async () => {
    const { app } = await buildApp()

    const res = await app.request('/api/v1/pages', post({ name: 'blog/post', template: 'page-default' }))

    expect(res.status).toBe(200)
  })
})
