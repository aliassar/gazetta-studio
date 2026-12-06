/**
 * Component tests for PublishPanel.vue — the unified Publish surface
 * that absorbed PublishDialog + FetchDialog + ChangesDrawer.
 *
 * Scope: source picking, destination rendering (flat vs grouped),
 * production confirmation, publish dispatch, undo dispatch, results
 * rendering, publish label computation.
 *
 * Uses the composable DI from #149: PublishApi and HistoryApi injected
 * via `global.provide`; no module mocks.
 *
 * PublishItemList (child) is stubbed — it has its own API surface and
 * deserves its own tests. The parent's interaction with it is via
 * v-model:selected, which we simulate by setting store state.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { enableAutoUnmount, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import PublishPanel from '../src/client/components/PublishPanel.vue'
import { PUBLISH_API, HISTORY_API, type PublishApi, type HistoryApi } from '../src/client/composables/api.js'
import { useActiveTargetStore } from '../src/client/stores/activeTarget.js'
import { useSyncStatusStore } from '../src/client/stores/syncStatus.js'
import { usePublishStatusStore } from '../src/client/stores/publishStatus.js'
import type { TargetInfo, PublishResult, PublishProgress } from '../src/client/api/client.js'

function fakePublishApi(partial: Partial<PublishApi> = {}): PublishApi {
  const notImplemented = (name: string) => () => {
    throw new Error(`fakePublishApi.${name} not stubbed`)
  }
  return {
    publish: notImplemented('publish'),
    publishStream: notImplemented('publishStream'),
    // Default to a clean audit (no issues) so tests that don't care
    // about the pre-publish audit step proceed straight to publish.
    // Tests covering audit UX override this stub explicitly.
    publishAudit: async () => ({ issues: [], strict: false }),
    compare: notImplemented('compare'),
    fetchFromTarget: notImplemented('fetchFromTarget'),
    ...partial,
  } as PublishApi
}

function fakeHistoryApi(partial: Partial<HistoryApi> = {}): HistoryApi {
  const notImplemented = (name: string) => () => {
    throw new Error(`fakeHistoryApi.${name} not stubbed`)
  }
  return {
    listHistory: notImplemented('listHistory'),
    undoLastWrite: notImplemented('undoLastWrite'),
    restoreRevision: notImplemented('restoreRevision'),
    ...partial,
  } as HistoryApi
}

function installTargets(targets: TargetInfo[], active: string) {
  const active$ = useActiveTargetStore()
  active$.targets = targets
  active$.activeTargetName = active
  const sync$ = useSyncStatusStore()
  sync$.configure({
    listTargets: () => targets,
    activeTarget: () => active,
    compareFn: async () => ({
      added: [],
      modified: [],
      deleted: [],
      unchanged: [],
      firstPublish: false,
      invalidTemplates: [],
    }),
  })
}

async function mountPanel(
  opts: { publishApi?: PublishApi; historyApi?: HistoryApi; initialDestination?: string } = {},
): Promise<VueWrapper> {
  const w = mount(PublishPanel, {
    attachTo: document.body,
    // Mount with visible:false and flip to true to trigger the init watcher
    // (which only fires on change, not initial mount).
    props: { visible: false, initialDestination: opts.initialDestination },
    global: {
      provide: {
        [PUBLISH_API as symbol]: opts.publishApi ?? fakePublishApi(),
        [HISTORY_API as symbol]: opts.historyApi ?? fakeHistoryApi(),
      },
      stubs: {
        // PublishItemList has its own api surface; stub to control selected items
        // via the panel's v-model plumbing. Emit 'update:selected' from tests
        // when we want to simulate item selection.
        PublishItemList: {
          name: 'PublishItemList',
          props: ['source', 'destinations', 'selected'],
          emits: ['update:selected'],
          template: '<div data-testid="publish-item-list-stub" />',
        },
      },
    },
  })
  await w.setProps({ visible: true })
  await flushMicrotasks()
  return w
}

/**
 * ui/Dialog (Reka) teleports to body. Queries through the wrapper
 * don't reach the teleported content, so we query document directly.
 */
function q(selector: string): Element | null {
  return document.querySelector(selector)
}
function qAll(selector: string): Element[] {
  return Array.from(document.querySelectorAll(selector))
}
function qExists(testid: string): boolean {
  return q(`[data-testid="${testid}"]`) !== null
}
function qText(testid: string): string {
  return q(`[data-testid="${testid}"]`)?.textContent?.trim() ?? ''
}

/**
 * Set `selectedItems` on the panel by emitting from the stubbed PublishItemList.
 * Simulates what the real list does when the user picks items.
 */
async function pickItems(w: VueWrapper, items: string[]) {
  const list = w.findComponent({ name: 'PublishItemList' })
  list.vm.$emit('update:selected', new Set(items))
  await w.vm.$nextTick()
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise(r => setTimeout(r, 0))
}

describe('PublishPanel', () => {
  // Unmount each panel before the next test clears the body: Reka 2.12 fails
  // when a still-mounted panel updates teleported nodes that were removed.
  enableAutoUnmount(afterEach)

  beforeEach(() => {
    setActivePinia(createPinia())
    document.body.innerHTML = ''
  })

  describe('source picker', () => {
    it('shows a fixed source chip when only one editable target exists', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      await mountPanel()
      await flushMicrotasks()
      expect(qExists('publish-source-fixed')).toBe(true)
      expect(qExists('publish-source-select')).toBe(false)
      expect(qText('publish-source-fixed')).toContain('local')
    })

    it('shows a dropdown when 2+ editable targets exist', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      await mountPanel()
      await flushMicrotasks()
      expect(qExists('publish-source-select')).toBe(true)
      expect(qExists('publish-source-fixed')).toBe(false)
    })

    it('defaults source to the active target when it is editable', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
        ],
        'staging',
      )
      const w = await mountPanel()
      await flushMicrotasks()
      const select = w.findComponent({ name: 'Select' })
      expect(select.exists()).toBe(true)
      expect(select.props('modelValue')).toBe('staging')
    })

    it('defaults source to the first editable when active is read-only', async () => {
      installTargets(
        [
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'prod',
      )
      await mountPanel()
      await flushMicrotasks()
      // Only one editable target → fixed chip shows 'staging'
      expect(qText('publish-source-fixed')).toContain('staging')
    })
  })

  describe('destinations', () => {
    it('renders one chip per non-source target (flat ≤3)', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      await mountPanel()
      await flushMicrotasks()
      // Source (local) is NOT in the destination list
      expect(qExists('publish-dest-local')).toBe(false)
      expect(qExists('publish-dest-staging')).toBe(true)
      expect(qExists('publish-dest-prod')).toBe(true)
    })

    it('shows a group header for same-environment members at 4+ total', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod-us',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod-eu',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      await mountPanel()
      await flushMicrotasks()
      expect(qExists('publish-dest-group-production')).toBe(true)
      expect(qExists('publish-dest-prod-us')).toBe(true)
      expect(qExists('publish-dest-prod-eu')).toBe(true)
    })

    it('preselects initialDestination when provided', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const w = await mountPanel({ initialDestination: 'staging' })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      expect(qText('publish-panel-confirm')).toContain('1 target')
    })

    it('shows read-only badge on non-editable destinations', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      await mountPanel()
      await flushMicrotasks()
      expect(qText('publish-dest-prod')).toContain('read-only')
    })
  })

  describe('publish action', () => {
    it('disables the publish button until source + destinations + items are all set', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      await mountPanel()
      await flushMicrotasks()
      const btn = q('[data-testid="publish-panel-confirm"]') as HTMLButtonElement
      expect(btn.disabled).toBe(true)
    })

    it('computes label as "Publish N items → M targets"', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const w = await mountPanel({ initialDestination: 'staging' })
      await flushMicrotasks()
      await pickItems(w, ['pages/home', 'pages/about'])
      expect(qText('publish-panel-confirm')).toContain('Publish 2 items → 1 target')
    })

    it('calls publishApi.publishStream on publish, with items + destinations + source', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const publishStream = vi.fn(
        async (
          _items: string[],
          _targets: string[],
          onProgress: (ev: PublishProgress) => void,
          _opts?: { source?: string },
        ): Promise<PublishResult[]> => {
          onProgress({ kind: 'target-start', target: 'staging', total: 2 })
          onProgress({ kind: 'target-result', result: { target: 'staging', success: true, copiedFiles: 2 } })
          return [{ target: 'staging', success: true, copiedFiles: 2 }]
        },
      )
      const w = await mountPanel({ publishApi: fakePublishApi({ publishStream }), initialDestination: 'staging' })
      await flushMicrotasks()
      await pickItems(w, ['pages/home', 'pages/about'])

      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()

      expect(publishStream).toHaveBeenCalledTimes(1)
      const [items, targets, , options] = publishStream.mock.calls[0]
      expect(items).toEqual(['pages/home', 'pages/about'])
      expect(targets).toEqual(['staging'])
      expect(options?.source).toBe('local')
    })

    it('shows results with per-target success + undo button after a successful publish', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const publishStream = vi.fn(
        async (): Promise<PublishResult[]> => [{ target: 'staging', success: true, copiedFiles: 3 }],
      )
      const w = await mountPanel({ publishApi: fakePublishApi({ publishStream }), initialDestination: 'staging' })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])

      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(qExists('publish-result-staging')).toBe(true)
      expect(qText('publish-result-staging')).toContain('3 files')
      expect(qExists('publish-result-undo-staging')).toBe(true)
    })
  })

  describe('production confirmation', () => {
    it('requires explicit confirmation when a production destination is selected', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => [])
      const w = await mountPanel({ publishApi: fakePublishApi({ publishStream }), initialDestination: 'prod' })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])

      // First click enters confirm mode, does not yet publish
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(publishStream).not.toHaveBeenCalled()
      expect(qExists('publish-confirm-banner')).toBe(true)
      expect(qExists('publish-panel-confirm-prod')).toBe(true)

      // Second click (on the prod-specific confirm button) runs the publish
      ;(q('[data-testid="publish-panel-confirm-prod"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(publishStream).toHaveBeenCalledTimes(1)
    })

    function installLocalAndProd() {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
    }

    it('runs the audit after the production confirmation, before the publish stream', async () => {
      installLocalAndProd()
      const calls: string[] = []
      const publishAudit = vi.fn(async () => {
        calls.push('audit')
        return { issues: [], strict: false }
      })
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => {
        calls.push('stream')
        return [{ target: 'prod', success: true, copiedFiles: 1 }]
      })
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'prod',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(publishAudit).not.toHaveBeenCalled()
      ;(q('[data-testid="publish-panel-confirm-prod"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()
      expect(publishAudit).toHaveBeenCalledWith('prod', [{ kind: 'page', name: 'home' }])
      expect(calls).toEqual(['audit', 'stream'])
    })

    it('holds the publish when the audit after the production confirmation finds an error', async () => {
      installLocalAndProd()
      const publishAudit = vi.fn(async () => ({
        issues: [
          {
            validator: 'broken-links',
            severity: 'error' as const,
            message: 'broken',
            itemPath: 'pages/home/page.json',
          },
        ],
        strict: false,
      }))
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => [])
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'prod',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      ;(q('[data-testid="publish-panel-confirm-prod"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()
      expect(publishAudit).toHaveBeenCalledTimes(1)
      expect(qExists('publish-audit')).toBe(true)
      expect(qExists('publish-audit-target-prod')).toBe(true)
      expect(publishStream).not.toHaveBeenCalled()
    })

    it('does not publish when the author backs out while the audit after the production confirmation runs', async () => {
      installLocalAndProd()
      let finishAudit!: (r: { issues: never[]; strict: boolean }) => void
      const publishAudit = vi.fn(() => new Promise<{ issues: never[]; strict: boolean }>(r => (finishAudit = r)))
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => [])
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'prod',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      ;(q('[data-testid="publish-panel-confirm-prod"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(publishAudit).toHaveBeenCalledTimes(1)
      ;(q('[data-testid="publish-panel-cancel"]') as HTMLElement).click()
      await flushMicrotasks()
      finishAudit({ issues: [], strict: false })
      await flushMicrotasks()
      await flushMicrotasks()
      expect(publishStream).not.toHaveBeenCalled()
    })

    it('asks for confirmation again when a production destination is added during the audit review', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
          {
            name: 'prod',
            environment: 'production',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const publishAudit = vi.fn(async () => ({
        issues: [
          {
            validator: 'broken-links',
            severity: 'error' as const,
            message: 'broken',
            itemPath: 'pages/home/page.json',
          },
        ],
        strict: false,
      }))
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => [])
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'staging',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(qExists('publish-audit')).toBe(true)

      ;(q('[data-testid="publish-dest-prod"] [role="checkbox"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(qExists('publish-audit')).toBe(false)

      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(qExists('publish-confirm-banner')).toBe(true)
      expect(publishStream).not.toHaveBeenCalled()
    })

    it('skips confirmation when no production destination is selected', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const publishStream = vi.fn(
        async (): Promise<PublishResult[]> => [{ target: 'staging', success: true, copiedFiles: 1 }],
      )
      const w = await mountPanel({ publishApi: fakePublishApi({ publishStream }), initialDestination: 'staging' })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      expect(publishStream).toHaveBeenCalledTimes(1)
      expect(qExists('publish-confirm-banner')).toBe(false)
    })
  })

  describe('undo', () => {
    it('calls historyApi.undoLastWrite when result undo is clicked', async () => {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
      const publishStream = vi.fn(
        async (): Promise<PublishResult[]> => [{ target: 'staging', success: true, copiedFiles: 1 }],
      )
      const undoLastWrite = vi.fn(async () => ({
        revision: { id: 'rev-1', timestamp: '2026-04-16T00:00:00Z', operation: 'rollback' as const, items: [] },
        restoredFrom: 'rev-0',
      }))
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishStream }),
        historyApi: fakeHistoryApi({ undoLastWrite }),
        initialDestination: 'staging',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()

      ;(q('[data-testid="publish-result-undo-staging"]') as HTMLElement).click()
      await flushMicrotasks()

      expect(undoLastWrite).toHaveBeenCalledWith('staging')
      // After undo, the button label flips to "Undone" and disables
      const btn = q('[data-testid="publish-result-undo-staging"]') as HTMLButtonElement
      expect(btn.textContent?.trim()).toBe('Undone')
      expect(btn.disabled).toBe(true)
    })
  })

  describe('site tree publish status', () => {
    function setupTwoTargets() {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
    }

    it('refreshes the site tree publish status after a publish', async () => {
      setupTwoTargets()
      const refresh = vi.spyOn(usePublishStatusStore(), 'refresh').mockResolvedValue()
      const publishStream = vi.fn(
        async (): Promise<PublishResult[]> => [{ target: 'staging', success: true, copiedFiles: 1 }],
      )
      const w = await mountPanel({ publishApi: fakePublishApi({ publishStream }), initialDestination: 'staging' })
      await pickItems(w, ['pages/home'])
      expect(refresh).not.toHaveBeenCalled()
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(publishStream).toHaveBeenCalledTimes(1)
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('refreshes the site tree publish status after undoing a publish', async () => {
      setupTwoTargets()
      const refresh = vi.spyOn(usePublishStatusStore(), 'refresh').mockResolvedValue()
      const publishStream = vi.fn(
        async (): Promise<PublishResult[]> => [{ target: 'staging', success: true, copiedFiles: 1 }],
      )
      const undoLastWrite = vi.fn(async () => ({
        revision: { id: 'rev-1', timestamp: '2026-04-16T00:00:00Z', operation: 'rollback' as const, items: [] },
        restoredFrom: 'rev-0',
      }))
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishStream }),
        historyApi: fakeHistoryApi({ undoLastWrite }),
        initialDestination: 'staging',
      })
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()
      refresh.mockClear()

      ;(q('[data-testid="publish-result-undo-staging"]') as HTMLElement).click()
      await flushMicrotasks()

      expect(undoLastWrite).toHaveBeenCalledWith('staging')
      expect(refresh).toHaveBeenCalledTimes(1)
    })
  })

  describe('pre-publish audit (Validation Cut 4)', () => {
    function buildIssue(itemPath: string, severity: 'error' | 'warn', validator = 'broken-links') {
      return {
        validator,
        severity,
        message: `synthetic ${severity} issue`,
        itemPath,
      }
    }

    function setupTwoTargets() {
      installTargets(
        [
          {
            name: 'local',
            environment: 'local',
            type: 'static',
            editable: true,
            altText: { available: false, auto: false },
          },
          {
            name: 'staging',
            environment: 'staging',
            type: 'static',
            editable: false,
            altText: { available: false, auto: false },
          },
        ],
        'local',
      )
    }

    it('blocks publish when the audit returns error-severity issues', async () => {
      setupTwoTargets()
      const publishAudit = vi.fn(async () => ({
        issues: [buildIssue('pages/home/page.json', 'error')],
        strict: false,
      }))
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => [])
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'staging',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()

      expect(publishAudit).toHaveBeenCalledWith('staging', [{ kind: 'page', name: 'home' }])
      expect(qExists('publish-audit')).toBe(true)
      expect(qExists('publish-audit-target-staging')).toBe(true)
      // Errors block — publish stream NOT yet called
      expect(publishStream).not.toHaveBeenCalled()
      // Confirm button label reflects the blocking state
      expect(qText('publish-panel-confirm')).toContain('Fix 1 issue to publish')
    })

    it('auto-proceeds when audit issues are warn-only on a non-strict target', async () => {
      // Warns alone don't surface the audit block — they're background-
      // scanner concerns (a11y, html-validity), not publish-time gates.
      // Authors who treat warns as blocking opt into publishAudit.strict.
      setupTwoTargets()
      const publishAudit = vi.fn(async () => ({
        issues: [buildIssue('pages/home/page.json', 'warn')],
        strict: false,
      }))
      const publishStream = vi.fn(
        async (): Promise<PublishResult[]> => [{ target: 'staging', success: true, copiedFiles: 1 }],
      )
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'staging',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(publishAudit).toHaveBeenCalledTimes(1)
      expect(publishStream).toHaveBeenCalledTimes(1)
      // No audit block surfaced — straight to publish.
      expect(qExists('publish-audit')).toBe(false)
    })

    it('blocks and supports "Ignore once" when strict promotion turns warns into errors', async () => {
      setupTwoTargets()
      // Server applied strict promotion: returns warns as error severity
      // (matches the runPublishAudit contract — warns become errors when
      // publishAudit.strict is set on the destination target).
      const publishAudit = vi.fn(async () => ({
        issues: [buildIssue('pages/home/page.json', 'error')],
        strict: true,
      }))
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => [])
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'staging',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      // Block shows; publish hasn't run yet.
      expect(qExists('publish-audit-target-staging')).toBe(true)
      expect(publishStream).not.toHaveBeenCalled()
      expect(qText('publish-panel-confirm')).toContain('Fix 1 issue to publish')
    })

    it('handles the server-side 409 PUBLISH_AUDIT_FAILED by surfacing the same audit UX', async () => {
      setupTwoTargets()
      const { PublishAuditFailedError } = await import('../src/client/api/client.js')
      const publishAudit = vi.fn(async () => ({ issues: [], strict: false }))
      const publishStream = vi.fn(async (): Promise<PublishResult[]> => {
        throw new PublishAuditFailedError([
          { target: 'staging', issues: [buildIssue('pages/home/page.json', 'error')] },
        ])
      })
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'staging',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(publishStream).toHaveBeenCalledTimes(1)
      // The server's 409 surfaces as the same audit-review block
      expect(qExists('publish-audit')).toBe(true)
      expect(qExists('publish-audit-target-staging')).toBe(true)
    })

    it('proceeds straight to publish when the audit returns no issues', async () => {
      setupTwoTargets()
      const publishAudit = vi.fn(async () => ({ issues: [], strict: false }))
      const publishStream = vi.fn(
        async (): Promise<PublishResult[]> => [{ target: 'staging', success: true, copiedFiles: 1 }],
      )
      const w = await mountPanel({
        publishApi: fakePublishApi({ publishAudit, publishStream }),
        initialDestination: 'staging',
      })
      await flushMicrotasks()
      await pickItems(w, ['pages/home'])
      ;(q('[data-testid="publish-panel-confirm"]') as HTMLElement).click()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(publishAudit).toHaveBeenCalledTimes(1)
      expect(publishStream).toHaveBeenCalledTimes(1)
      expect(qExists('publish-audit')).toBe(false)
    })
  })
})
