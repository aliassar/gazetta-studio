/**
 * Unit tests for the history-recorder helper. Covers the two-phase
 * behavior: first revision scans the tree, subsequent revisions
 * overlay deltas from the previous snapshot.
 */
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, expectTypeOf, beforeEach, vi } from 'vitest'
import type { BlobContent, HistoryProvider, RevisionInput } from '../src/history.js'
import { createContentRoot } from '../src/content-root.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { createHistoryProvider } from '../src/history-provider.js'
import { recordWrite } from '../src/history-recorder.js'
import { markElevated, runWithOrigin } from '../src/request-origin.js'
import { memoryStorage } from './_helpers/memory-storage.js'

const isHistoryObjectPath = (path: string) => /^\.gazetta\/history\/objects(?:\/|$)/.test(path.replaceAll('\\', '/'))

// memoryStorage now imported from _helpers — all storage mocks share
// one canonical impl that satisfies the full StorageProvider contract.

describe('recordWrite', () => {
  let storage: ReturnType<typeof memoryStorage>
  beforeEach(() => {
    storage = memoryStorage()
  })

  it('first recordWrite emits a baseline revision then the delta revision', async () => {
    // Seed some content before the first save.
    storage.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': '{"template":"page-default"}',
      'pages/about/page.json': '{"template":"page-default"}',
      'fragments/header/fragment.json': '{"template":"header-layout"}',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    // Simulate a save of pages/home: author just edited the manifest.
    storage.seed({ 'pages/home/page.json': '{"template":"page-default","content":{"title":"Home"}}' })
    const rev = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [
        {
          path: 'pages/home/page.json',
          content: '{"template":"page-default","content":{"title":"Home"}}',
        },
      ],
    })

    // First call produces TWO revisions: a baseline capturing the pre-
    // save scan, then the delta revision for the save itself. This
    // makes "undo my first save" a well-defined operation (there's an
    // earlier revision to restore to).
    const list = await history.listRevisions()
    expect(list).toHaveLength(2)
    // listRevisions returns newest-first — the returned rev matches the head.
    expect(list[0].id).toBe(rev.id)
    const baseline = await history.readRevision(list[1].id)
    expect(baseline.message).toBe('Initial baseline')
    const manifest = await history.readRevision(rev.id)
    // Full tree captured — not just the one item that was written.
    expect(Object.keys(manifest.snapshot).sort()).toEqual([
      'fragments/header/fragment.json',
      'pages/about/page.json',
      'pages/home/page.json',
      'site.config.ts',
    ])
  })

  it('a failed child-directory listing fails the baseline instead of recording an incomplete one (#1098 review)', async () => {
    // A transient readDir error on one item directory must abort the
    // baseline: recording without that directory's manifests would let a
    // later restore DELETE them as "absent from the snapshot".
    const inner = memoryStorage()
    inner.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': 'home',
      'pages/about/page.json': 'about',
      'pages/about/page.fr.json': 'about-fr',
    })
    const storage = {
      ...inner,
      async readDir(path: string) {
        if (path.endsWith('pages/about')) throw new Error('storage transient')
        return inner.readDir(path)
      },
    }
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await expect(
      recordWrite({
        history,
        contentRoot,
        operation: 'save',
        items: [{ path: 'pages/home/page.json', content: 'home-v2' }],
      }),
    ).rejects.toThrow(/storage transient/)
    // Nothing recorded - an incomplete baseline was not persisted.
    expect(await history.listRevisions()).toHaveLength(0)
  })

  it('a failed nested-directory listing cannot silently omit a subtree; directories are listed once (#1100 review)', async () => {
    // Depth >= 2: recursion into an existing subdirectory must reuse the
    // listing the parent already fetched. Re-listing behind a catch would
    // swallow transient errors and omit the subtree from the baseline,
    // with the same restore-deletes consequence. This fault throws if the
    // directory is listed a SECOND time, so a regression that reintroduces
    // a swallowed re-listing fails here instead of reaching users.
    const inner = memoryStorage()
    inner.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/about/page.json': 'about',
      'pages/about/[id]/page.json': 'nested',
    })
    let aboutListings = 0
    const storage = {
      ...inner,
      async readDir(path: string) {
        if (path.endsWith('pages/about') && ++aboutListings === 2) throw new Error('storage transient')
        return inner.readDir(path)
      },
    }
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/about/page.json', content: 'about-v2' }],
    })

    const list = await history.listRevisions()
    const baseline = await history.readRevision(list[1].id)
    expect(Object.keys(baseline.snapshot)).toContain('pages/about/[id]/page.json')
    expect(aboutListings).toBe(1)
  })

  it('a failed root scan-location listing fails the baseline instead of recording an empty one (#1100 review)', async () => {
    // The root probe must not treat a transient/permission listing error
    // as "location missing": that would record a baseline without the
    // whole location, and restore would delete every manifest in it.
    const inner = memoryStorage()
    inner.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': 'home',
    })
    const storage = {
      ...inner,
      async readDir(path: string) {
        if (path === 'pages') throw new Error('storage transient')
        return inner.readDir(path)
      },
    }
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await expect(
      recordWrite({
        history,
        contentRoot,
        operation: 'save',
        items: [{ path: 'pages/home/page.json', content: 'home-v2' }],
      }),
    ).rejects.toThrow(/storage transient/)
    expect(await history.listRevisions()).toHaveLength(0)
  })

  it('a genuinely missing root scan location still scans as empty (#1100 review)', async () => {
    // Missing-location semantics are preserved: providers whose readDir
    // throws on absent directories (fs, S3) must not fail the write when
    // the location simply does not exist.
    const inner = memoryStorage()
    inner.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': 'home',
    })
    const storage = {
      ...inner,
      async readDir(path: string) {
        if (path === 'fragments') throw new Error('ENOENT: no such directory')
        return inner.readDir(path)
      },
    }
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: 'home-v2' }],
    })

    const list = await history.listRevisions()
    expect(list).toHaveLength(2)
    const baseline = await history.readRevision(list[1].id)
    expect(Object.keys(baseline.snapshot)).toContain('pages/home/page.json')
  })

  // chmod-based: only meaningful where permissions are enforced and the
  // test runner is not root (root ignores 0o000).
  const canChmod = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

  it.skipIf(!canChmod)(
    'a scan location under an unsearchable ancestor fails the baseline instead of recording it empty (#1105 review)',
    async () => {
      // Real filesystem provider: an EACCES from readDir must not be
      // downgraded to "location missing" by exists() - that recorded an
      // empty baseline over existing content, and a later restore would
      // DELETE the real manifests. Reproduced end-to-end on #1105.
      const base = mkdtempSync(join(tmpdir(), 'gaz-rec-eacces-'))
      mkdirSync(join(base, 'site/pages/home'), { recursive: true })
      writeFileSync(join(base, 'site.config.ts'), "export default { name: 'demo' }\n")
      writeFileSync(join(base, 'site/pages/home/page.json'), 'home')
      chmodSync(join(base, 'site'), 0o000)
      try {
        const storage = createFilesystemProvider(base)
        const history = createHistoryProvider({ storage })
        const contentRoot = createContentRoot(storage)
        await expect(
          recordWrite({
            history,
            contentRoot,
            operation: 'save',
            items: [{ path: 'site/pages/home/page.json', content: 'home-v2' }],
            scanLocations: [{ dir: 'site/pages', manifest: 'page.json' }],
            scanRootFiles: [],
          }),
        ).rejects.toThrow(/EACCES/)
        expect(await history.listRevisions()).toHaveLength(0)
      } finally {
        chmodSync(join(base, 'site'), 0o755)
      }
    },
  )

  it('custom scan-location manifest names with regex metacharacters match literally (#1098 review)', async () => {
    storage.seed({
      'data/main/page+v2.json': 'exact',
      'data/main/pageeev2.json': 'unrelated - must NOT be captured',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      scanLocations: [{ dir: 'data', manifest: 'page+v2.json' }],
      scanRootFiles: [],
      items: [{ path: 'data/main/page+v2.json', content: 'exact-v2' }],
    })

    const list = await history.listRevisions()
    const baseline = await history.readRevision(list[1].id)
    const paths = Object.keys(baseline.snapshot)
    expect(paths).toContain('data/main/page+v2.json')
    expect(paths).not.toContain('data/main/pageeev2.json')
  })

  it('custom non-JSON scan-location manifests are captured exactly (#1098 review)', async () => {
    storage.seed({
      'records/main/records.yaml': 'yaml-content',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      scanLocations: [{ dir: 'records', manifest: 'records.yaml' }],
      scanRootFiles: [],
      items: [{ path: 'records/main/records.yaml', content: 'yaml-v2' }],
    })

    const list = await history.listRevisions()
    const baseline = await history.readRevision(list[1].id)
    expect(Object.keys(baseline.snapshot)).toContain('records/main/records.yaml')
  })

  it('baseline captures locale variant manifests, including nested pages (#1088)', async () => {
    // A translation that exists before the target has any history must
    // be in the first snapshot - otherwise undoing its first save
    // restores a baseline without it and DELETES it.
    storage.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': '{"template":"page-default"}',
      'pages/home/page.fr.json': '{"template":"page-default","content":{"title":"Accueil"}}',
      'pages/blog/[slug]/page.json': '{"template":"page-default"}',
      'pages/blog/[slug]/page.ja.json': '{"template":"page-default","content":{"title":"ホーム"}}',
      'fragments/header/fragment.json': '{"template":"header-layout"}',
      'fragments/header/fragment.pt-br.json': '{"template":"header-layout"}',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: '{"template":"page-default","edited":true}' }],
    })

    const list = await history.listRevisions()
    expect(list).toHaveLength(2)
    const baseline = await history.readRevision(list[1].id)
    expect(baseline.message).toBe('Initial baseline')
    const paths = Object.keys(baseline.snapshot)
    expect(paths).toContain('pages/home/page.json')
    expect(paths).toContain('pages/home/page.fr.json')
    expect(paths).toContain('pages/blog/[slug]/page.json')
    expect(paths).toContain('pages/blog/[slug]/page.ja.json')
    expect(paths).toContain('fragments/header/fragment.json')
    expect(paths).toContain('fragments/header/fragment.pt-br.json')
  })

  it.each(['save', 'publish'] as const)(
    'reuses unchanged blobs without fetching their bytes on %s (#1657)',
    async operation => {
      const history = createHistoryProvider({ storage })
      const binary = new Uint8Array([0, 255, 128])
      const initial = new Map<string, BlobContent>([
        ['keep', binary],
        ['keep-copy', binary],
        ['edit', 'old'],
        ['remove', 'gone'],
        ['café', 'old composed'],
        ['café', 'decomposed'],
      ])
      await history.recordRevision({ operation: 'save', items: initial })
      const readBytes = vi.spyOn(storage, 'readBytes')
      const readDir = vi.spyOn(storage, 'readDir')
      const exists = vi.spyOn(storage, 'exists')
      const writeBytes = vi.spyOn(storage, 'writeBytes')
      const hashLookingText = 'f'.repeat(64)

      const rev = await recordWrite({
        history,
        contentRoot: createContentRoot(storage),
        operation,
        items: [
          { path: 'edit', content: 'not the final edit' },
          { path: 'edit', content: hashLookingText },
          { path: 'copy', content: new TextEncoder().encode(hashLookingText), created: true },
          { path: 'remove', content: null },
          { path: 'café', content: 'new composed' },
        ],
      })

      expect(readBytes).not.toHaveBeenCalled()
      expect(readDir.mock.calls.filter(([path]) => isHistoryObjectPath(path))).toHaveLength(0)
      // Only supplied final contents need individual dedup checks.
      expect(exists.mock.calls.filter(([path]) => isHistoryObjectPath(path))).toHaveLength(3)
      expect(writeBytes).toHaveBeenCalledTimes(2)
      expect(rev.items).toEqual(['café', 'copy', 'edit', 'edit', 'remove'])
      expect(rev.created).toEqual(['copy'])

      const byContent = createHistoryProvider({ storage: memoryStorage() })
      initial.set('edit', hashLookingText)
      initial.set('copy', new TextEncoder().encode(hashLookingText))
      initial.delete('remove')
      initial.set('café', 'new composed')
      const full = await byContent.recordRevision({ operation, items: initial })
      const next = (await history.readRevision(rev.id)).snapshot
      expect(next.edit).not.toBe(hashLookingText)
      // Check exact serialization, including relative ordering for
      // localeCompare ties (composed and decomposed Unicode paths).
      expect(JSON.stringify(next)).toEqual(JSON.stringify((await byContent.readRevision(full.id)).snapshot))
    },
  )

  it.each(['absent', 'directory', 'unreadable'] as const)(
    'defers errors about a carried blob that is %s until it is read',
    async condition => {
      const history = createHistoryProvider({ storage })
      const previous = await history.recordRevision({
        operation: 'save',
        items: new Map([['keep', 'original']]),
      })
      const hash = (await history.readRevision(previous.id)).snapshot.keep!
      const key = `.gazetta/history/objects/${hash.slice(0, 2)}/${hash.slice(2)}`
      if (condition !== 'unreadable') await storage.rm(key)
      if (condition === 'directory') storage.seed({ [`${key}/not-a-blob`]: 'not bytes at the expected path' })
      const readBytes = vi.spyOn(storage, 'readBytes')
      if (condition === 'unreadable') readBytes.mockRejectedValueOnce(new Error('GET denied'))

      const next = await recordWrite({
        history,
        contentRoot: createContentRoot(storage),
        operation: 'save',
        items: [{ path: 'change', content: 'changed' }],
      })

      expect(readBytes).not.toHaveBeenCalled()
      expect((await history.readRevision(next.id)).snapshot.keep).toBe(hash)
      expect((await history.listRevisions()).map(rev => rev.id)).toEqual([next.id, previous.id])
      await expect(history.readBlob(hash)).rejects.toThrow(condition === 'unreadable' ? 'GET denied' : 'ENOENT')
      expect(readBytes).toHaveBeenCalledWith(key)
    },
  )

  it('rejects a malformed carried hash before any write, but can replace that path', async () => {
    const history = createHistoryProvider({ storage })
    const prior = await history.recordRevision({ operation: 'save', items: new Map([['keep', 'original']]) })
    const manifest = await history.readRevision(prior.id)
    storage.seed({
      [`.gazetta/history/revisions/${prior.id}.json`]: JSON.stringify({
        ...manifest,
        snapshot: { keep: 'not-a-sha256-hash' },
      }),
    })
    const read = vi.spyOn(storage, 'readBytes')
    const write = vi.spyOn(storage, 'writeBytes')
    const unchanged = {
      history,
      contentRoot: createContentRoot(storage),
      operation: 'publish' as const,
      items: [{ path: 'new', content: 'changed' }],
    }
    await expect(recordWrite(unchanged)).rejects.toThrow(/invalid blob hash/)
    expect(read).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect((await history.listRevisions()).map(rev => rev.id)).toEqual([prior.id])

    const replaced = await recordWrite({ ...unchanged, items: [{ path: 'keep', content: 'replacement' }] })
    expect(read).not.toHaveBeenCalled()
    expect(write).toHaveBeenCalledTimes(1)
    const { snapshot } = await history.readRevision(replaced.id)
    expect(new TextDecoder().decode(await history.readBlob(snapshot.keep!))).toBe('replacement')
  })

  it('preserves legacy error handling when a decorated provider reads an unavailable blob', async () => {
    const history: HistoryProvider = { ...createHistoryProvider({ storage }) }
    const prior = await history.recordRevision({ operation: 'save', items: new Map([['keep', 'original']]) })
    const hash = (await history.readRevision(prior.id)).snapshot.keep!
    await storage.rm(`.gazetta/history/objects/${hash.slice(0, 2)}/${hash.slice(2)}`)

    await expect(
      recordWrite({
        history,
        contentRoot: createContentRoot(storage),
        operation: 'publish',
        items: [{ path: 'edit', content: 'changed' }],
      }),
    ).rejects.toThrow(/ENOENT/)
    expect((await history.listRevisions()).map(rev => rev.id)).toEqual([prior.id])
  })

  it.each(['spread wrapper', 'prototype wrapper', 'descriptor copy', 'delegating proxy', 'overridden method'] as const)(
    'still uses bytes for a %s',
    async variant => {
      // Compile-time regression test: old consumers access content directly.
      expectTypeOf<RevisionInput['items']>().toEqualTypeOf<Map<string, string | Uint8Array>>()
      const base = createHistoryProvider({ storage })
      const raw = base.recordRevision
      await raw({ operation: 'save', items: new Map([['keep', 'original']]) })
      const recordRevision = vi.fn(async (input: RevisionInput) => {
        const retained: string | Uint8Array = input.items.get('keep')!
        expect(retained).toBeInstanceOf(Uint8Array)
        if (typeof retained !== 'string') expect(new TextDecoder().decode(retained)).toBe('original')
        expect(input.items.get('edit')).toBe('new')
        return raw(input)
      })
      let history: HistoryProvider = base
      if (variant === 'delegating proxy') {
        history = new Proxy(base, {
          get: (target, key) => (key === 'recordRevision' ? recordRevision : Reflect.get(target, key, target)),
        })
      } else {
        if (variant === 'spread wrapper') history = { ...base }
        if (variant === 'prototype wrapper') history = Object.create(base)
        if (variant === 'descriptor copy')
          history = Object.defineProperties({}, Object.getOwnPropertyDescriptors(base)) as HistoryProvider
        history.recordRevision = recordRevision
      }
      const readBytes = vi.spyOn(storage, 'readBytes')

      const result = await recordWrite({
        history,
        contentRoot: createContentRoot(storage),
        operation: 'publish',
        items: [{ path: 'edit', content: 'new' }],
      })

      expect(readBytes).toHaveBeenCalledTimes(1)
      expect(recordRevision).toHaveBeenCalledTimes(1)
      expect((await history.readRevision(result.id)).snapshot).toHaveProperty('keep')
    },
  )

  it('includes request origin updates made during a legacy blob read', async () => {
    const base = createHistoryProvider({ storage })
    await base.recordRevision({ operation: 'save', items: new Map([['keep', 'original']]) })
    const history: HistoryProvider = {
      ...base,
      async readBlob(hash) {
        markElevated()
        return base.readBlob(hash)
      },
    }

    const rev = await runWithOrigin({ channel: 'token', author: 'actor', elevated: false }, () =>
      recordWrite({
        history,
        contentRoot: createContentRoot(storage),
        operation: 'save',
        items: [{ path: 'new', content: 'updated' }],
      }),
    )
    expect(rev).toMatchObject({ channel: 'token', author: 'actor', elevated: true })
  })

  it.each([
    { label: 'absent', snapshot: undefined },
    { label: 'null', snapshot: null },
    { label: 'non-object', snapshot: false },
    { label: 'array', snapshot: [] },
  ])('does not rescan live content for a malformed stored snapshot ($label)', async ({ snapshot }) => {
    const history = createHistoryProvider({ storage })
    const prior = await history.recordRevision({ operation: 'save', items: new Map() })
    const manifest = await history.readRevision(prior.id)
    storage.seed({
      'site.config.ts': 'live config must not be pulled into history',
      [`.gazetta/history/revisions/${prior.id}.json`]: JSON.stringify({ ...manifest, snapshot }),
    })
    const readFile = vi.spyOn(storage, 'readFile')
    const writeBytes = vi.spyOn(storage, 'writeBytes')
    await expect(
      recordWrite({
        history,
        contentRoot: createContentRoot(storage),
        operation: 'publish',
        items: [{ path: 'new', content: 'must not be written' }],
      }),
    ).rejects.toThrow(`Invalid history snapshot: ${prior.id}`)
    expect(readFile).not.toHaveBeenCalledWith('site.config.ts')
    expect(writeBytes).not.toHaveBeenCalled()
    expect((await history.listRevisions()).map(rev => rev.id)).toEqual([prior.id])
  })

  it('treats a valid empty snapshot as history instead of rescanning the current tree', async () => {
    const history = createHistoryProvider({ storage })
    await history.recordRevision({ operation: 'save', items: new Map() })
    storage.seed({ 'site.config.ts': 'live config must not be pulled into history' })
    const readFile = vi.spyOn(storage, 'readFile')

    const after = await recordWrite({
      history,
      contentRoot: createContentRoot(storage),
      operation: 'save',
      items: [{ path: 'new', content: 'changed' }],
    })

    expect(readFile).not.toHaveBeenCalledWith('site.config.ts')
    expect(Object.keys((await history.readRevision(after.id)).snapshot)).toEqual(['new'])
  })

  it('preserves a readBlob observer on a built-in provider', async () => {
    const history = createHistoryProvider({ storage })
    await history.recordRevision({ operation: 'save', items: new Map([['keep', 'original']]) })
    const readBlob = vi.spyOn(history, 'readBlob')
    await recordWrite({
      history,
      contentRoot: createContentRoot(storage),
      operation: 'save',
      items: [{ path: 'new', content: 'updated' }],
    })
    expect(readBlob).toHaveBeenCalledTimes(1)
  })

  it('history permits readable object shards that do not allow directory listing', async () => {
    const history = createHistoryProvider({ storage })
    const readDir = storage.readDir
    const list = vi.spyOn(storage, 'readDir').mockImplementation(path => {
      if (isHistoryObjectPath(path)) return Promise.reject(new Error('LIST denied'))
      return readDir(path)
    })
    const before = await history.recordRevision({ operation: 'save', items: new Map([['keep', 'original']]) })
    const after = await recordWrite({
      history,
      contentRoot: createContentRoot(storage),
      operation: 'save',
      items: [{ path: 'new', content: 'updated' }],
    })
    expect(list.mock.calls.every(([path]) => !isHistoryObjectPath(path))).toBe(true)
    expect((await history.readRevision(after.id)).snapshot.keep).toBe(
      (await history.readRevision(before.id)).snapshot.keep,
    )
  })

  it('second revision overlays the delta onto the previous snapshot', async () => {
    storage.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': 'v1',
      'pages/about/page.json': 'unchanged',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: 'v1' }],
    })

    // Second save — only pages/home changes, pages/about carries forward.
    const rev2 = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: 'v2' }],
    })

    const m2 = await history.readRevision(rev2.id)
    expect(Object.keys(m2.snapshot).sort()).toEqual(['pages/about/page.json', 'pages/home/page.json', 'site.config.ts'])
    // pages/about carries forward with an unchanged hash (same blob).
    // Grab the first save's revision (= head-1; the oldest is baseline).
    const list = await history.listRevisions()
    const firstSaveId = list[1].id
    const m1 = await history.readRevision(firstSaveId)
    expect(m2.snapshot['pages/about/page.json']).toBe(m1.snapshot['pages/about/page.json'])
    // pages/home has a different hash.
    expect(m2.snapshot['pages/home/page.json']).not.toBe(m1.snapshot['pages/home/page.json'])
  })

  it('null content marks a deletion in the next snapshot', async () => {
    storage.seed({
      'pages/home/page.json': 'v1',
      'pages/old-contact/page.json': 'gone',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: 'v1' }],
    })

    const rev2 = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/old-contact/page.json', content: null }],
    })

    const m = await history.readRevision(rev2.id)
    expect(m.snapshot).not.toHaveProperty('pages/old-contact/page.json')
    expect(m.snapshot).toHaveProperty('pages/home/page.json')
  })

  it('publish revision passes source + operation through to the manifest', async () => {
    storage.seed({ 'pages/home/page.json': 'local-content' })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    const rev = await recordWrite({
      history,
      contentRoot,
      operation: 'publish',
      source: 'local',
      message: 'promote local → prod',
      items: [{ path: 'pages/home/page.json', content: 'local-content' }],
    })

    const m = await history.readRevision(rev.id)
    expect(m.operation).toBe('publish')
    expect(m.source).toBe('local')
    expect(m.message).toBe('promote local → prod')
  })

  it('nested page routes are captured in the initial scan', async () => {
    storage.seed({
      'pages/blog/[slug]/page.json': '{"template":"blog-post"}',
      'pages/blog/hello/page.json': '{"template":"blog-post"}',
      'pages/home/page.json': '{"template":"page-default"}',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    const rev = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: '{"template":"page-default"}' }],
    })
    const m = await history.readRevision(rev.id)
    expect(Object.keys(m.snapshot).sort()).toEqual([
      'pages/blog/[slug]/page.json',
      'pages/blog/hello/page.json',
      'pages/home/page.json',
    ])
  })

  it('unchanged content across revisions dedupes via content-addressed blobs', async () => {
    storage.seed({
      'pages/home/page.json': 'same',
      'pages/about/page.json': 'same',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)
    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: 'same' }],
    })
    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: 'same' }],
    })
    // Two items with identical content + two revisions, but only one blob.
    const blobs = [...storage.dump().keys()].filter(k => k.startsWith('.gazetta/history/objects/'))
    expect(blobs).toHaveLength(1)
  })
})

describe('recordWrite affected items (#1078)', () => {
  let storage: ReturnType<typeof memoryStorage>
  beforeEach(() => {
    storage = memoryStorage()
  })

  it('lists only the paths each write changed; the snapshot still holds the full tree', async () => {
    storage.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': '{"v":1}',
      'pages/about/page.json': '{"v":1}',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: '{"v":2}' }],
    })
    const second = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/about/page.json', content: '{"v":2}' }],
    })

    // The second save's revision names only the second page.
    expect(second.items).toEqual(['pages/about/page.json'])
    const manifest = await history.readRevision(second.id)
    expect(manifest.items).toEqual(['pages/about/page.json'])
    // The snapshot still holds both pages plus the root file.
    expect(Object.keys(manifest.snapshot).sort()).toEqual([
      'pages/about/page.json',
      'pages/home/page.json',
      'site.config.ts',
    ])
    // The first save's revision names only its own write; the baseline
    // still lists everything it captured.
    const list = await history.listRevisions()
    const baseline = list.find(r => r.message === 'Initial baseline')!
    const firstSave = list.find(r => r.id !== second.id && r.id !== baseline.id)!
    expect(firstSave.items).toEqual(['pages/home/page.json'])
    expect(baseline.items).toEqual(['pages/about/page.json', 'pages/home/page.json', 'site.config.ts'])
  })

  it('a delete names the deleted path even though it leaves the snapshot', async () => {
    storage.seed({
      'site.config.ts': "export default { name: 'demo' }\n",
      'pages/home/page.json': '{"v":1}',
      'pages/about/page.json': '{"v":1}',
    })
    const history = createHistoryProvider({ storage })
    const contentRoot = createContentRoot(storage)

    await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/home/page.json', content: '{"v":2}' }],
    })
    const del = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: 'pages/about/page.json', content: null }],
    })

    expect(del.items).toEqual(['pages/about/page.json'])
    const manifest = await history.readRevision(del.id)
    expect(manifest.items).toEqual(['pages/about/page.json'])
    expect(manifest.snapshot).not.toHaveProperty('pages/about/page.json')
    expect(manifest.snapshot).toHaveProperty('pages/home/page.json')
  })
})
