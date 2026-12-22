import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createContentRoot } from '../src/content-root.js'
import { createHistoryProvider } from '../src/history-provider.js'
import { recordWrite } from '../src/history-recorder.js'
import { restoreRevision } from '../src/history-restorer.js'
import { memoryStorage } from './_helpers/memory-storage.js'

const sha = (content: string | Uint8Array) => createHash('sha256').update(content).digest('hex')

describe('recording history from the previous snapshot (#1657)', () => {
  beforeEach(() => {
    // Keep revision order deterministic even if the wall clock moves backwards.
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each(['save', 'publish'] as const)('does not read unchanged blobs on %s', async operation => {
    const storage = memoryStorage()
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    const bytes = Uint8Array.of(0, 255, 128, 7)
    storage.seed({ 'site.config.ts': 'export default {}' })
    const first = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [
        { path: 'assets/one.bin', content: bytes },
        { path: 'pages/a/page.json', content: '{"title":"café"}' },
      ],
    })
    const previous = (await history.readRevision(first.id)).snapshot
    expect(previous).toEqual({
      'site.config.ts': sha('export default {}'),
      'assets/one.bin': sha(bytes),
      'pages/a/page.json': sha('{"title":"café"}'),
    })

    // All old paths stay unchanged. Even the new path reuses existing bytes.
    const readBytes = vi.spyOn(storage, 'readBytes')
    const writeBytes = vi.spyOn(storage, 'writeBytes')
    const next = await recordWrite({
      history,
      contentRoot,
      operation,
      items: [{ path: 'assets/copy.bin', content: bytes.slice(), created: true }],
    })
    expect((await history.readRevision(next.id)).snapshot).toEqual({ ...previous, 'assets/copy.bin': sha(bytes) })
    expect(next.items).toEqual(['assets/copy.bin'])
    expect(next.created).toEqual(['assets/copy.bin'])
    expect(writeBytes).not.toHaveBeenCalled()
    expect(readBytes).not.toHaveBeenCalled()
  })

  it('preserves baseline hashes, changed bytes, removals and forward undo', async () => {
    const storage = memoryStorage()
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    const config = 'site.config.ts'
    const original = 'export default { name: "démo" }'
    // A 64-hex-character *content* string must not be mistaken for an existing hash.
    const literal = 'a'.repeat(64)
    const oldBytes = Uint8Array.of(0, 255, 128)
    const newBytes = Uint8Array.of(0, 255, 129)
    const asset = 'logo.bin'
    const page = 'pages/home/page.json'
    const pageContent = '{"template":"page-default"}'
    storage.seed({ [config]: original })
    const first = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [
        { path: asset, content: oldBytes },
        { path: page, content: pageContent },
      ],
    })
    storage.seedBytes({ [asset]: oldBytes })
    storage.seed({ [page]: pageContent })
    const [, baseline] = await history.listRevisions()
    expect((await history.readRevision(baseline.id)).snapshot).toEqual({ [config]: sha(original) })
    const before = { [config]: sha(original), [asset]: sha(oldBytes), [page]: sha(pageContent) }
    expect((await history.readRevision(first.id)).snapshot).toEqual(before)

    const published = await recordWrite({
      history,
      contentRoot,
      operation: 'publish',
      source: 'local',
      items: [
        { path: config, content: null },
        { path: asset, content: newBytes },
        { path: 'notice.txt', content: literal, created: true },
      ],
    })
    await storage.rm(config)
    storage.seedBytes({ [asset]: newBytes })
    storage.seed({ 'notice.txt': literal })
    expect((await history.readRevision(published.id)).snapshot).toEqual({
      [asset]: sha(newBytes),
      [page]: sha(pageContent),
      'notice.txt': sha(literal),
    })
    expect(published.items).toEqual([asset, 'notice.txt', config])
    expect(await history.readBlob(sha(newBytes))).toEqual(newBytes)
    expect(new TextDecoder().decode(await history.readBlob(sha(literal)))).toBe(literal)

    const undo = await restoreRevision({ history, contentRoot, revisionId: first.id })
    expect(undo.restoredFrom).toBe(first.id)
    expect((await history.readRevision(undo.id)).snapshot).toEqual(before)
    expect(await storage.readFile(config)).toBe(original)
    expect(await storage.readBytes(asset)).toEqual(oldBytes)
    expect(await storage.exists('notice.txt')).toBe(false)
  })
})
