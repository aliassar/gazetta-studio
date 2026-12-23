/**
 * The router's unsaved-changes guard on a target change (#2070). The
 * top-bar switcher asks before it navigates; Back, Forward and links that
 * carry another `?target=` reach the router directly, so the router asks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { api, type TargetInfo } from '../src/client/api/client.js'
import { createRouter } from '../src/client/router.js'
import { useActiveTargetStore } from '../src/client/stores/activeTarget.js'
import { useEditingStore } from '../src/client/stores/editing.js'
import { useEditorStructuralStore } from '../src/client/stores/editorStructural.js'
import { useSiteStore } from '../src/client/stores/site.js'
import { useUnsavedGuardStore } from '../src/client/stores/unsavedGuard.js'

const target = (name: string): TargetInfo => ({
  name,
  environment: 'local',
  type: 'static',
  editable: true,
  altText: { available: false, auto: false },
})
const components = [
  { name: 'hero', template: 'hero', content: {} },
  { name: 'features', template: 'features', content: {} },
]
const detail = { name: 'home', route: '/', template: 'page-default', content: {}, components, dir: 'pages/home' }

const onLocal = '/pages/home/edit'
const onStaging = '/pages/home/edit?target=staging'

let router: ReturnType<typeof createRouter>

const url = () => window.location.pathname + window.location.search
const activeTarget = () => useActiveTargetStore().activeTargetName
const dialog = () => useUnsavedGuardStore()
const edit = () => useEditorStructuralStore().moveComponent({ kind: 'page', name: 'home' }, components, 0, 1)

/** Go Back or Forward, and let the navigation run until it ends or asks. */
async function travel(delta: 1 | -1) {
  const moved = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }))
  router.go(delta)
  await moved
  await flushPromises()
}

async function answer(result: 'save' | 'discard' | 'cancel') {
  dialog().respond(result)
  // Cancel puts the URL back with another history move, which jsdom runs as a task.
  await new Promise(resolve => setTimeout(resolve, 20))
  await flushPromises()
}

beforeEach(async () => {
  setActivePinia(createPinia())
  useSiteStore().$patch({ manifest: { name: 'main' } as never })
  useActiveTargetStore().configure({ loadTargets: async () => [target('local'), target('staging')] })
  vi.spyOn(api, 'getPageWithEtag').mockImplementation(
    async () => ({ data: structuredClone(detail), etag: 'v1' }) as never,
  )
  router = createRouter()
})
afterEach(() => {
  router.options.history.destroy()
  vi.restoreAllMocks()
})

describe('Back or Forward to another target with unsaved edits', () => {
  /** The edited page is open on `from`; one history step away it is open on `to`. */
  const cases = [
    { name: 'Back, to a named target', first: onStaging, second: onLocal, delta: -1, from: 'local', to: 'staging' },
    { name: 'Back, to the default target', first: onLocal, second: onStaging, delta: -1, from: 'staging', to: 'local' },
    { name: 'Forward', first: onLocal, second: onStaging, delta: 1, from: 'local', to: 'staging' },
  ] as const

  describe.each(cases)('$name', ({ first, second, delta, from, to }) => {
    let editedUrl: string

    beforeEach(async () => {
      await router.push(first)
      // An explicit target: a plain push keeps the current one.
      await router.push({ path: onLocal, query: { target: second === onStaging ? 'staging' : undefined } })
      if (delta === 1) await travel(-1)
      expect(activeTarget()).toBe(from)
      editedUrl = url()
      edit()
      await travel(delta)
    })

    it('asks before switching', () => {
      expect(dialog().visible).toBe(true)
      expect(activeTarget()).toBe(from)
    })

    it('Cancel keeps the target, the URL and the edit', async () => {
      await answer('cancel')
      expect(activeTarget()).toBe(from)
      expect(url()).toBe(editedUrl)
      expect(useEditingStore().hasPendingEdits).toBe(true)
      expect(dialog().visible).toBe(false)
    })

    it("Don't Save drops the edit and switches", async () => {
      await answer('discard')
      expect(activeTarget()).toBe(to)
      expect(useEditingStore().hasPendingEdits).toBe(false)
      expect(dialog().visible).toBe(false)
    })

    it('Save writes to the target the edit was made on, then switches', async () => {
      const savedTo: (string | null)[] = []
      vi.spyOn(api, 'updatePage').mockImplementation(async () => {
        savedTo.push(activeTarget())
        return { ok: true, etag: 'v2' } as never
      })
      await answer('save')
      expect(savedTo).toEqual([from])
      expect(activeTarget()).toBe(to)
    })

    it('a failed save keeps the target and the edit', async () => {
      vi.spyOn(api, 'updatePage').mockRejectedValue(new Error('Disk full'))
      await answer('save')
      expect(activeTarget()).toBe(from)
      expect(url()).toBe(editedUrl)
      expect(useEditingStore().hasPendingEdits).toBe(true)
    })
  })
})

describe('the dialog opens only when the target changes', () => {
  it.each([
    ['the default target named in the URL', onLocal, 'local'],
    ['a target that does not exist, from the default target', onLocal, 'gone'],
  ])('%s: no dialog', async (_case, start, name) => {
    await router.push(start)
    edit()
    await router.push({ path: onLocal, query: { target: name } })
    expect(dialog().visible).toBe(false)
    expect(activeTarget()).toBe('local')
    expect(useEditingStore().hasPendingEdits).toBe(true)
  })

  it('a target that does not exist, from another target: asks, since the default target opens', async () => {
    await router.push(onStaging)
    edit()
    void router.push({ path: onLocal, query: { target: 'gone' } })
    await flushPromises()
    expect(dialog().visible).toBe(true)
    await answer('discard')
    expect(activeTarget()).toBe('local')
    expect(url()).toBe(onLocal)
  })

  it('opening another component on a non-default target: no dialog', async () => {
    await router.push(onStaging)
    edit()
    await router.push({ hash: '#features' })
    expect(dialog().visible).toBe(false)
    expect(activeTarget()).toBe('staging')
  })

  it('no unsaved edits: Back switches at once', async () => {
    await router.push(onStaging)
    await router.push({ path: onLocal, query: { target: undefined } })
    await travel(-1)
    expect(dialog().visible).toBe(false)
    expect(activeTarget()).toBe('staging')
  })
})
