/**
 * PurgeModal — the confirmation that "Delete permanently" opens (#1342).
 *
 *   - hidden unless the archive store asks for purge confirmation
 *   - Delete sends DELETE /purge and closes on success
 *   - a 409 DELETE_BLOCKED hands over to the purge-blocked state
 *   - any other failure shows its message in the modal
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import PurgeModal from '../src/client/components/PurgeModal.vue'
import { useArchiveStore, type ArchiveTarget } from '../src/client/stores/archive.js'

const fetchMock = vi.fn()
const routerPush = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush, currentRoute: { value: { query: { target: 'local' } } } }),
}))

beforeEach(() => {
  setActivePinia(createPinia())
  document.body.innerHTML = ''
  fetchMock.mockReset()
  routerPush.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

const archived: ArchiveTarget = { kind: 'page', name: 'old-landing', archived: true }

function render() {
  return mount(PurgeModal, { attachTo: document.body })
}

function q(testid: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testid}"]`)
}

describe('PurgeModal', () => {
  it('is hidden unless purge confirmation was asked for', async () => {
    render()
    await flushPromises()
    expect(q('purge-modal')).toBeNull()
  })

  it('opens when the store asks for purge confirmation and names the item', async () => {
    render()
    useArchiveStore().askPurge(archived)
    await flushPromises()
    expect(q('purge-modal')).not.toBeNull()
    expect(document.body.textContent).toContain('old-landing')
  })

  it('Delete sends the purge request and closes on success', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, name: 'old-landing' }) })
    render()
    const archive = useArchiveStore()
    archive.askPurge(archived)
    await flushPromises()
    ;(q('purge-confirm') as HTMLButtonElement).click()
    await flushPromises()
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toContain('/pages/old-landing/purge')
    expect((init as RequestInit).method).toBe('DELETE')
    expect(archive.status).toBe('idle')
    expect(q('purge-modal')).toBeNull()
    // The item is gone: the editor leaves it for the site root, keeping the target.
    expect(routerPush).toHaveBeenCalledWith({ path: '/', query: { target: 'local' } })
  })

  it('hands over to the purge-blocked state on 409 DELETE_BLOCKED', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ code: 'DELETE_BLOCKED', aliases: [{ kind: 'page', name: 'older' }], liveRefs: [] }),
    })
    render()
    const archive = useArchiveStore()
    archive.askPurge(archived)
    await flushPromises()
    ;(q('purge-confirm') as HTMLButtonElement).click()
    await flushPromises()
    expect(archive.status).toBe('purge-blocked')
    expect(q('purge-modal')).toBeNull()
  })

  it('shows the server message when the purge is refused', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ code: 'FORBIDDEN', detail: 'Missing capability delete:pages' }),
    })
    render()
    useArchiveStore().askPurge(archived)
    await flushPromises()
    ;(q('purge-confirm') as HTMLButtonElement).click()
    await flushPromises()
    expect(q('purge-error')?.textContent).toContain('Missing capability delete:pages')
  })

  it('Cancel closes without a request', async () => {
    render()
    const archive = useArchiveStore()
    archive.askPurge(archived)
    await flushPromises()
    ;(q('purge-cancel') as HTMLButtonElement).click()
    await flushPromises()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(archive.status).toBe('idle')
  })
})
