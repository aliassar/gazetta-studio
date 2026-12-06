/**
 * Archive, restore and purge failures reach the author (#1342): a
 * refused request shows its message instead of the dialog closing
 * silently.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ArchiveModal from '../src/client/components/ArchiveModal.vue'
import ArchiveBanner from '../src/client/components/ArchiveBanner.vue'
import PurgeBlockedModal from '../src/client/components/PurgeBlockedModal.vue'
import { useArchiveStore } from '../src/client/stores/archive.js'
import { useSiteStore } from '../src/client/stores/site.js'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), currentRoute: { value: { query: {} } } }),
}))
vi.mock('../src/client/api/client.js', async orig => {
  const real = (await orig()) as Record<string, unknown>
  return { ...real, api: { ...(real.api as object), getTargets: vi.fn(async () => []) } }
})

const fetchMock = vi.fn()

beforeEach(() => {
  setActivePinia(createPinia())
  document.body.innerHTML = ''
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

function refuse(status: number, detail: string) {
  fetchMock.mockResolvedValueOnce({
    ok: false,
    status,
    statusText: 'Refused',
    json: async () => ({ code: status === 403 ? 'FORBIDDEN' : 'ARCHIVE_HAS_LIVE_REFS', detail }),
  })
}

function q(testid: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testid}"]`)
}

describe('archive failures show their message', () => {
  it('a 403 from archive stays in the archive modal with the message', async () => {
    refuse(403, 'Missing capability archive:pages')
    mount(ArchiveModal, { attachTo: document.body })
    const archive = useArchiveStore()
    archive.askArchive({ kind: 'page', name: 'about', archived: false })
    await flushPromises()
    ;(q('archive-confirm') as HTMLButtonElement).click()
    await flushPromises()
    expect(q('archive-modal')).not.toBeNull()
    expect(q('archive-error')?.textContent).toContain('Missing capability archive:pages')
  })

  it('a 409 from restore shows the message on the banner', async () => {
    refuse(409, 'A redirect has no content to restore')
    const site = useSiteStore()
    site.pages = [{ name: 'about', route: '/about', template: 'page-default', archived: true }] as never
    mount(ArchiveBanner, { attachTo: document.body, props: { kind: 'page', name: 'about' } })
    await flushPromises()
    ;(q('archive-restore-page-about') as HTMLButtonElement).click()
    await flushPromises()
    expect(q('archive-banner-error')?.textContent).toContain('A redirect has no content to restore')
  })

  it('a failed retry from the purge-blocked modal stays there with the message', async () => {
    mount(PurgeBlockedModal, { attachTo: document.body })
    const archive = useArchiveStore()
    archive.item = { kind: 'page', name: 'about', archived: true }
    archive.blockedAliases = [{ kind: 'page', name: 'old' }]
    archive.status = 'purge-blocked'
    await flushPromises()
    // Drop alias succeeds, the retried purge is refused.
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) })
    refuse(403, 'Missing capability delete:pages')
    ;(q('purge-blocked-drop-old') as HTMLButtonElement).click()
    await flushPromises()
    expect(q('purge-blocked-modal')).not.toBeNull()
    expect(document.body.textContent).toContain('Missing capability delete:pages')
  })
})
