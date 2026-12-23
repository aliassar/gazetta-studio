/**
 * #2026 — a write that clears the list cache while `GET /pages` or
 * `GET /fragments` is still loading the site must not be undone by that
 * request caching the list from before the write.
 *
 * The first read of the held file returns what was on disk before the
 * write, but only once the write has been answered.
 */
import { describe, expect, it } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { buildAndCache } from '../src/cache/build.js'
import { createMemoryCache } from '../src/cache/memory.js'
import { forSite } from '../src/cache/per-site.js'
import { createHistoryProvider } from '../src/history-provider.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import { memoryStorage } from './_helpers/memory-storage.js'

const json = (value: unknown) => JSON.stringify(value)
const page = (extra = {}) => json({ template: 'page-default', content: { title: 'T' }, components: [], ...extra })
const fragment = (extra = {}) => json({ template: 'bar', components: [], ...extra })
const archived = { archived: true, archivedAt: '2026-01-01T00:00:00.000Z', archivedBy: 'x' }

function setup() {
  const storage = memoryStorage()
  storage.seed({
    'pages/home/page.json': page(),
    'pages/old/page.json': page(archived),
    'fragments/header/fragment.json': fragment(),
    'fragments/old/fragment.json': fragment(archived),
  })
  const readFile = storage.readFile.bind(storage)
  let held: { path: string; reached: () => void; released: Promise<void> } | null = null
  storage.readFile = async path => {
    const content = await readFile(path)
    if (held?.path === path) {
      const { reached, released } = held
      held = null
      reached()
      await released
    }
    return content
  }
  const targetConfigs = {
    local: {
      storage,
      type: 'esi' as const,
      environment: 'local' as const,
      editable: true,
      // Undo needs history, which public storage never keeps.
      publicStorage: false,
    },
  }
  const source = {
    ...createSourceContext({
      storage,
      siteDir: '',
      projectSiteDir: '/test-project',
      manifest: { name: 'test-site', targets: targetConfigs, locales: { default: 'en', supported: ['en', 'fr'] } },
      history: createHistoryProvider({ storage }),
    }),
    targetName: 'local',
  }
  const app = createAdminApp({
    source,
    siteDir: '/test-project',
    templatesDir: '/test-project/templates',
    targets: new Map([['local', storage]]),
    targetConfigs,
    disableCacheStatsLogger: true,
    validators: createValidatorRegistry([]),
  })

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/v1${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: json(body) }),
    })
    expect(res.ok, `${method} ${path}: ${await res.clone().text()}`).toBe(true)
    return res.json()
  }
  /** Start a list request and stop it after it read `path`; the returned function lets it finish. */
  const startList = async (list: string, path: string) => {
    let release = () => {}
    const released = new Promise<void>(r => (release = r))
    const reached = new Promise<void>(r => (held = { path, reached: r, released }))
    const response = send('GET', list)
    await reached
    return () => {
      release()
      return response
    }
  }
  return { send, startList, source }
}

type Send = ReturnType<typeof setup>['send']

const WRITES: [string, (send: Send, kind: 'page' | 'fragment') => Promise<unknown>][] = [
  ['save', (send, k) => send('PUT', `/${k}s/${k === 'page' ? 'home' : 'header'}`, { template: 'changed' })],
  ['locale save', (send, k) => send('PUT', `/${k}s/${k === 'page' ? 'home' : 'header'}?locale=fr`, { content: {} })],
  ['create', (send, k) => send('POST', `/${k}s`, { name: 'new', template: 'bar' })],
  ['archive', (send, k) => send('POST', `/${k}s/${k === 'page' ? 'home' : 'header'}/archive`, {})],
  ['unarchive', (send, k) => send('POST', `/${k}s/old/unarchive`, {})],
  ['purge', (send, k) => send('DELETE', `/${k}s/old/purge`)],
  ['alias', (send, k) => send('PATCH', `/${k}s/old/alias`, { aliasOf: k === 'page' ? 'home' : 'header' })],
  ['rename', (send, k) => send('POST', `/${k}s/${k === 'page' ? 'home' : 'header'}/rename`, { to: 'moved' })],
  ['redirect', (send, k) => send('POST', `/${k}-redirects`, { from: 'gone', to: k === 'page' ? 'home' : 'header' })],
]

describe.each([
  ['page', '/pages', 'pages/home/page.json'],
  ['fragment', '/fragments', 'fragments/header/fragment.json'],
] as const)('%s list requested before a write and answered after it (#2026)', (kind, list, file) => {
  it.each(WRITES)('%s: the next list includes the write', async (_, write) => {
    const { send, startList, source } = setup()
    const finish = await startList(list, file)
    await write(send, kind)
    const before = await finish()
    const next = await send('GET', list)
    // What a request with nothing cached answers.
    await source.cache.invalidatePrefix(`${kind}s:`)
    const fresh = await send('GET', list)
    expect(fresh).not.toEqual(before)
    expect(next).toEqual(fresh)
  })

  it('undo: the next list includes the restored revision', async () => {
    const { send, startList } = setup()
    const name = kind === 'page' ? 'home' : 'header'
    const { template } = JSON.parse(kind === 'page' ? page() : fragment())
    await send('PUT', `${list}/${name}`, { template: 'changed' })
    const finish = await startList(list, file)
    await send('POST', '/history/undo?target=local')
    await finish()
    expect(await send('GET', list)).toContainEqual(expect.objectContaining({ name, template }))
  })

  it('several writes during one load are all in the next list', async () => {
    const { send, startList } = setup()
    const finish = await startList(list, file)
    await send('POST', list, { name: 'one', template: 'bar' })
    await send('POST', list, { name: 'two', template: 'bar' })
    await finish()
    const names = (await send('GET', list)).map((i: { name: string }) => i.name)
    expect(names).toEqual(expect.arrayContaining(['one', 'two']))
  })

  it("a list cached by a newer request isn't replaced by the older one", async () => {
    const { send, startList } = setup()
    const finish = await startList(list, file)
    await send('POST', list, { name: 'new', template: 'bar' })
    const newer = await send('GET', list)
    await finish()
    expect(await send('GET', list)).toEqual(newer)
  })
})

describe('buildAndCache', () => {
  const cacheFor = () => forSite(createMemoryCache(), 'main')

  it('caches the value when nothing was invalidated, or only other keys were', async () => {
    const cache = cacheFor()
    await buildAndCache(cache, 'pages:summary', async () => 'a')
    expect(await cache.get('pages:summary')).toBe('a')
    await buildAndCache(cache, 'pages:summary', async () => {
      await cache.invalidatePrefix('fragments:')
      return 'b'
    })
    expect(await cache.get('pages:summary')).toBe('b')
  })

  it('returns the value without caching it when its prefix was invalidated meanwhile', async () => {
    const cache = cacheFor()
    const value = await buildAndCache(cache, 'pages:summary', async () => {
      await cache.invalidatePrefix('pages:')
      return 'old'
    })
    expect(value).toBe('old')
    expect(await cache.get('pages:summary')).toBeNull()
  })

  it('stops listening after a build, also when it fails', async () => {
    const cache = cacheFor()
    let listeners = 0
    const counted = {
      ...cache,
      subscribe: (handler: Parameters<typeof cache.subscribe>[0]) => {
        listeners++
        const stop = cache.subscribe(handler)
        return () => {
          listeners--
          stop()
        }
      },
    }
    await buildAndCache(counted, 'k', async () => 'v')
    await expect(buildAndCache(counted, 'k2', () => Promise.reject(new Error('disk')))).rejects.toThrow('disk')
    expect(listeners).toBe(0)
    expect(await cache.get('k2')).toBeNull()
  })
})
