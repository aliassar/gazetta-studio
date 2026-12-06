/**
 * Publish pipeline (per-run) — orchestrator for one publish operation
 * (N items × M targets × locale variants).
 *
 * Today admin's POST `/api/publish` and CLI's `runPublish` each inline
 * the same fan-out: validate → scan templates → loadSite → expand
 * dependencies → init targets → loop (target × item) → write dep
 * indices → write site manifest → cache purge → record history →
 * audit. Two callers, ~1500 lines of duplicated orchestration.
 *
 * `publishRun` is the seam both callers route through. Per-item core
 * (`publishItemCore` in publish-item.ts) handles single-item rendering;
 * this orchestrator owns cross-item concerns: dependency expansion via
 * `findDependentsFromSidecars`, shared template-scan, shared loadSite,
 * per-target init, fan-out fail-soft, progress emission, aggregate
 * result.
 *
 * Pipeline order is locked semantics, not configuration. Per-run:
 *
 *   1. validate input (items + targets non-empty, names known)
 *   2. capability gate per target (publish:non-production /
 *      publish:production via Principal)
 *   3. boot: scan + hash templates ONCE
 *   4. boot: loadSite ONCE per source
 *   5. expand items via findDependentsFromSidecars (transitive —
 *      publishing @header pulls dependent pages)
 *   6. boot: init target storage (registry connect, per-target type
 *      resolution per design-rendering.md)
 *   7. the publish-approval gate is not here: it runs in the shared
 *      target-publish function (publish-target.ts step 0, review
 *      workflow cut 12), before publishRun, so a gated target never
 *      reaches this loop
 *   8. (RESERVED) dispatchBeforePublishRun hooks
 *   9. for each target: { for each item: per-item pipeline }
 *  10. dependency indices: each published item replaces its own edges
 *      (publishItemCore); with `force`, the target's indices are
 *      wiped before the item loop so the loop rebuilds them
 *  11. for each target: publishSiteManifest (site.json snapshot)
 *  12. cache purge: runs in the shared target-publish function
 *      (publish-target.ts, publish-undo cut 1, #1426) - publishRun
 *      itself never purges
 *  13. record history revision per target (opt-in via `history`;
 *      callers routing through the shared function leave this and
 *      `copySourceItems` unset - the shared function records and
 *      copies itself so each target gets exactly one revision)
 *  14. (RESERVED) dispatchAfterPublishRun hooks
 *  15. audit success per (item, target, outcome)
 *  16. (RESERVED) cascades — Soft-Delete Q6 auto-cancel scheduled
 *      actions on publish-of-archived
 *  17. aggregate PublishRunResult, return
 *
 * Boot fail-fast (steps 1-6), per-item/per-target fail-soft (Q4 lock).
 */

import { publishAssets } from './assets/publish.js'
import { publishItems } from './publish.js'
import type { Principal } from './auth/types.js'
import { createContentRoot, type ContentRoot } from './content-root.js'
import { publishFragment, resolveFragmentRenderMode } from './fragments/publish.js'
import { fragmentHashLookup } from './fragment-hashes.js'
import { hashManifest } from './hash.js'
import { siteAssetHashes } from './asset-hashes.js'
import type { HistoryProvider } from './history.js'
import { recordWrite, type WrittenItem } from './history-recorder.js'
import { localeFilename } from './locale.js'
import { resolveTargetLanguages, versionRoutePrefix } from './target-locales.js'
import { publishPage, resolvePageRenderMode } from './pages/publish.js'
import { assetDeliveryFor } from './transforms/delivery.js'
import type { PublishItemKind, PublishItemResult, PublishRenderMode, PublishTarget } from './publish-item.js'
import { publishSiteManifest, wipeDepIndices } from './publish-rendered.js'
import { removeHashSidecar } from './sidecars.js'
import { mapLimit } from './concurrency.js'
import type { Site } from './site-loader.js'
import { templateHashesFrom, type TemplateInfo } from './templates-scan.js'
import { getType } from './types.js'

/**
 * Map the config's target type onto the publish pipeline's rendering
 * type. Config `TargetType` is still `'static' | 'dynamic'`, and today's
 * `'dynamic'` is the ESI target: a worker assembles pages from separately
 * published fragments at request time. The pipeline already speaks the
 * three-type taxonomy of design-rendering.md (`'esi'` = ESI placeholders;
 * `'dynamic'` = request-time SSR with static page fallback), so passing
 * `'dynamic'` through baked every page and broke fragment-only publishes.
 * When design-rendering.md Cut 1 widens `TargetType`, this mapping goes.
 */
function renderTargetType(type: 'static' | 'dynamic'): PublishTarget['type'] {
  return type === 'dynamic' ? 'esi' : 'static'
}
import type { PurgeStrategy, SiteManifest, StorageProvider, TargetConfig } from './types.js'

/**
 * Reference to one item being published. Locale undefined =
 * default locale variant only; locale set = explicit variant
 * (caller can split a single page name into multiple ItemRefs
 * for per-locale fan-out).
 */
export interface PublishItemRef {
  readonly kind: PublishItemKind
  readonly name: string
  readonly locale?: string
}

/**
 * Per-target outcome. Fan-out fail-soft (Q4): one target's failure
 * doesn't block others. `failed: true` when target init failed OR
 * when ALL items for this target failed; otherwise `false` even
 * when some items failed (per-item failures live in items[]).
 */
export interface PublishTargetResult {
  readonly name: string
  readonly failed: boolean
  readonly failureReason?: string
  /** Files written across this target (sum of item.files). */
  readonly filesWritten: number
  /** Files removed across this target (sum of item.removed). */
  readonly filesRemoved: number
}

/**
 * Aggregate result of one publish run. `ok` derived: every item
 * succeeded AND every target succeeded. Caller (CLI exit code,
 * admin response status) reads this directly.
 */
export interface PublishRunResult {
  readonly ok: boolean
  readonly items: readonly PublishItemResult[]
  readonly targets: readonly PublishTargetResult[]
}

/**
 * Streaming progress event. Emitted via `onProgress` callback in
 * input. Admin route forwards to SSE; CLI writes to stdout.
 */
export type PublishProgressEvent =
  | { readonly kind: 'run-start'; readonly totalItems: number; readonly totalTargets: number }
  | { readonly kind: 'target-start'; readonly target: string }
  | {
      readonly kind: 'item-start'
      readonly item: PublishItemRef
      readonly target: string
      readonly mode: PublishRenderMode
    }
  | { readonly kind: 'item-done'; readonly result: PublishItemResult; readonly target: string }
  | { readonly kind: 'target-done'; readonly result: PublishTargetResult }
  | { readonly kind: 'run-done'; readonly result: PublishRunResult }

/**
 * Inputs to `publishRun`. Caller assembles items + targets + source
 * wiring; orchestrator does the rest.
 */
export interface PublishRunInput {
  /**
   * Items to publish. v1 spine treats this list verbatim — caller
   * (CLI / admin route) does dependency expansion via
   * `findDependentsFromSidecars` BEFORE calling. Reserved future:
   * orchestrator owns expansion when CLI + admin both migrate.
   */
  readonly items: readonly PublishItemRef[]
  /** Target names to publish to (must exist in `targetStorages` + `targetConfigs`). */
  readonly targets: readonly string[]
  /**
   * Loaded site. Caller does `loadSite()` ONCE for the publish run
   * (loadSite is heavy; orchestrator reuses across all items × targets).
   */
  readonly site: Site
  /** Source content tree — used by per-item core for sidecar refs. */
  readonly sourceRoot: ContentRoot
  /** Project-level site manifest (drives target type resolution etc.). */
  readonly siteManifest: SiteManifest
  /**
   * Per-target storage providers (registry-resolved). Caller calls
   * `createTargetRegistry` and unwraps before passing.
   */
  readonly targetStorages: ReadonlyMap<string, StorageProvider>
  /**
   * Per-target manifest hashes for incremental publish. A caller that
   * supplies them must hash like `compareTargets`: `hashManifest(item,
   * { templateHashes, fragmentHashes: fragmentHashLookup(site, …)(locale),
   * topLevelFragmentsComposedAtRequest, assetHashes: await siteAssetHashes(site) })`
   * (see fragment-hashes.ts, asset-hashes.ts).
   * Optional — when absent and `templateInfos` is supplied, orchestrator
   * computes the same per-item hashes inline.
   */
  readonly itemHashes?: ReadonlyMap<string, string>
  /**
   * Pre-scanned templates. When supplied, orchestrator uses the
   * derived hashes for sidecar emission AND short-circuits with
   * `TEMPLATE_INVALID` when invalid templates are detected. Caller
   * (CLI / admin route) does the scan once before the run.
   *
   * When absent, orchestrator skips template-hash computation and
   * trusts caller-supplied `itemHashes`.
   */
  readonly templateInfos?: readonly TemplateInfo[]
  /**
   * Per-target asset publish. When true (default), orchestrator runs
   * `publishAssets` per target before per-item renders so static-mode
   * pages don't bake in URLs to bytes that aren't on the target yet.
   */
  readonly publishAssetsBeforeItems?: boolean
  /**
   * Per-target site manifest emit. When true (default), orchestrator
   * runs `publishSiteManifest` after items publish so target's
   * `site.json` reflects the source's site name + version.
   */
  readonly publishSiteManifestAfter?: boolean
  /** Authenticated principal driving this publish (reserved for capability gates + audit). */
  readonly principal?: Principal
  /**
   * History provider for the target being published. When set, step 13
   * records a `publish` revision before any writes to the target, so the
   * first revision's baseline captures pre-publish state and undo
   * restores it. Caller passes it only when history is enabled for the
   * target. A provider is bound to one target's storage, so `history`
   * combined with multiple `targets` is refused at boot.
   */
  readonly history?: HistoryProvider
  /** Source (editable target) name recorded on the publish revision. */
  readonly historySource?: string

  /**
   * Copy the source item directories (manifests and sidecars) to the
   * target before the render loop - the same `publishItems` step the
   * admin route runs (`admin-api/routes/publish.ts`). Runs AFTER the
   * step-13 history record so the recorded baseline still captures
   * pre-publish target state. Opt-in: the admin route copies on its
   * own before calling publishRun, so it leaves this off; the CLI
   * passes it so CLI publishes go through the same pipeline and the
   * revision matches what is on the target (#1079 review).
   */
  readonly copySourceItems?: boolean
  /** Cache purge strategy (reserved — fire-and-forget post-publish). */
  readonly purgeStrategy?: PurgeStrategy
  /**
   * `--force`: wipe each target's dependency indices and forward
   * records before the item loop, so the items this run publishes
   * rebuild them. The item list itself is the caller's: publishRun
   * publishes every item it is given.
   */
  readonly force?: boolean
  /**
   * Whether items write their dependency edges and forward records on the
   * targets. The caller decides from the target's storage
   * (design-public-storage.md Q5); default true.
   */
  readonly writeDepIndices?: boolean
  /**
   * Assets the asset copy leaves out: their files were removed during the
   * publish, and the items using them aren't published (#1632).
   */
  readonly skipAssets?: ReadonlySet<string>
  /**
   * Leave page, fragment and asset manifests off the targets: the caller
   * sets it for a target with public storage (design-public-storage.md Q4).
   */
  readonly skipManifests?: boolean
  /** Streaming callback emitted at run / target / item boundaries. */
  readonly onProgress?: (event: PublishProgressEvent) => void
}

/**
 * Item-key encoding for `itemHashes` lookup. Mirrors compareTargets
 * convention: `pages/{name}` for default locale; `pages/{name}:{locale}`
 * for locale variants. Same for fragments.
 */
function itemKey(ref: PublishItemRef): string {
  const base = `${ref.kind === 'page' ? 'pages' : 'fragments'}/${ref.name}`
  return ref.locale ? `${base}:${ref.locale}` : base
}

/**
 * Publish pipeline orchestrator (per-run) — Cut 5.
 *
 * Ports the load-bearing fan-out from `cli/index.ts:runPublish` +
 * admin-api/routes/publish.ts: validate inputs → loop targets ×
 * items via `publishPage` / `publishFragment` → aggregate per-target
 * + per-item results → emit progress events.
 *
 * v1 scope (intentional): pure fan-out. Caller-supplied responsibilities
 * (kept in CLI / admin until Cuts 6-7 migrate them):
 *   - Template scan + hash (`scanTemplates` / `templateHashesFrom`)
 *   - loadSite (passed in via `input.site`)
 *   - Asset publish (publishAssets — runs before publishRun)
 *   - Dependency expansion (findDependentsFromSidecars — caller pre-expands items)
 *   - Compare/incremental skip (compareTargets — caller pre-filters items)
 *   - Site manifest emit (publishSiteManifest — runs after publishRun)
 *   - Cache purge (purgeStrategy — runs after publishRun, reserved input)
 *   - History recording for the admin route's source-copy step
 *     (recordWrite before publishItems — publishRun's step 13 covers
 *     the render-loop writes; the admin's own copy still precedes it.
 *     Callers that do not copy themselves pass `copySourceItems` and
 *     get the same publishItems step here, right after step 13.)
 *   - Audit events (per-item + per-run — reserved Cut 5+)
 *
 * Per Q4 fail-soft: per-target init failures fail just that target;
 * per-item failures continue with next item. Boot fail-fast (steps
 * 1-2) only when input is structurally invalid.
 */
export async function publishRun(input: PublishRunInput): Promise<PublishRunResult> {
  // Step 1 — validate input. Empty items + targets is fast-path
  // success (no-op); unknown target is operator error → boot fail-fast.
  if (input.items.length === 0 && input.targets.length === 0) {
    return { ok: true, items: [], targets: [] }
  }
  if (input.targets.length === 0) {
    throw new Error('publishRun: no targets specified')
  }
  for (const targetName of input.targets) {
    if (!input.targetStorages.has(targetName)) {
      throw new Error(`publishRun: target "${targetName}" not in registry`)
    }
  }
  // A HistoryProvider is bound to one target's storage; recording several
  // targets' publishes into one provider would corrupt that history.
  if (input.history && input.targets.length > 1) {
    throw new Error('publishRun: history is per-target — publish one target per run when recording history')
  }

  // Step 3 — template precheck. Invalid templates abort the run
  // (boot fail-fast per Q4) — refuse to publish broken templates.
  if (input.templateInfos) {
    const invalid = input.templateInfos.filter(t => !t.valid)
    if (invalid.length > 0) {
      throw new Error(`publishRun: refusing to publish with invalid templates: ${invalid.map(t => t.name).join(', ')}`)
    }
  }

  // Compute hash maps once: templateHashes for all items; fragment hashes
  // per locale, covering every fragment an item bakes in (#1090).
  const templateHashes = input.templateInfos ? templateHashesFrom([...input.templateInfos]) : new Map<string, string>()
  // Items change when an asset they use changes (#1334).
  const assetHashes = input.templateInfos ? await siteAssetHashes(input.site) : undefined
  const fragmentHashes = input.templateInfos
    ? fragmentHashLookup(input.site, templateHashes, assetHashes)
    : () => new Map<string, string>()

  // Defaults for per-target side-effects (Q5 spine steps 10-12).
  const doAssetPublish = input.publishAssetsBeforeItems ?? true
  const doSiteManifest = input.publishSiteManifestAfter ?? true

  input.onProgress?.({
    kind: 'run-start',
    totalItems: input.items.length,
    totalTargets: input.targets.length,
  })

  const allItems: PublishItemResult[] = []
  const allTargets: PublishTargetResult[] = []

  // Steps 9-12 condensed: loop targets × items. Per-target failure
  // (no storage) skips the whole target; per-item failures aggregate.
  for (const targetName of input.targets) {
    const targetStorage = input.targetStorages.get(targetName)
    if (!targetStorage) {
      // Defensive — already validated above, but keep typed.
      allTargets.push({
        name: targetName,
        failed: true,
        failureReason: 'target storage not initialized',
        filesWritten: 0,
        filesRemoved: 0,
      })
      continue
    }

    const targetConfig: TargetConfig | undefined = input.siteManifest.targets?.[targetName]
    const targetType = targetConfig ? renderTargetType(getType(targetConfig)) : 'static'
    const targetLanguages = resolveTargetLanguages(input.siteManifest, targetConfig)

    input.onProgress?.({ kind: 'target-start', target: targetName })

    const target: PublishTarget = {
      name: targetName,
      storage: targetStorage,
      type: targetType,
      seo: undefined,
      cache: targetConfig?.cache,
      assets: assetDeliveryFor(targetConfig),
      writeDepIndices: input.writeDepIndices ?? true,
      routePrefix: locale => versionRoutePrefix(targetLanguages, locale),
    }
    const targetRoot = createContentRoot(targetStorage)

    let targetFilesWritten = 0
    let targetFilesRemoved = 0
    let targetFailureReason: string | undefined
    const targetItemResults: PublishItemResult[] = []

    // Step 13 (runs first among the per-target steps) — record a
    // `publish` history revision BEFORE any writes to this target, so
    // the first revision's baseline captures pre-publish state and undo
    // restores it (#1079). Best-effort: a history failure never fails
    // the publish. Empty item runs record nothing.
    if (input.history && input.items.length > 0) {
      try {
        const historyItems = await collectItemsForHistory(input.sourceRoot, input.items)
        await recordWrite({
          history: input.history,
          contentRoot: targetRoot,
          operation: 'publish',
          source: input.historySource,
          items: historyItems,
        })
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          `publishRun: history record failed for ${targetName}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    // Step 13b - source manifest copy (opt-in; CLI passes this, the
    // admin route copies before calling publishRun). The target ends up
    // with the manifests the step-13 revision describes, so `undo`
    // restores the target's real pre-publish state. Runs after the
    // record so the baseline still captures pre-publish state. A copy
    // failure fails this target: publishing without it would leave the
    // revision describing files the target does not have.
    if (input.copySourceItems && input.items.length > 0) {
      try {
        const itemDirs = [
          ...new Set(input.items.map(ref => `${ref.kind === 'page' ? 'pages' : 'fragments'}/${ref.name}`)),
        ]
        const { copiedFiles } = await publishItems(input.sourceRoot, targetRoot, itemDirs, {
          skipManifests: input.skipManifests,
        })
        targetFilesWritten += copiedFiles
      } catch (err) {
        targetFailureReason = `source manifest copy failed: ${err instanceof Error ? err.message : String(err)}`
      }
    }

    // Step 10a — asset publish before per-item renders so static-mode
    // pages don't bake URLs to bytes that aren't on the target yet.
    // Per-target failure here marks the whole target failed (no
    // point publishing pages whose assets aren't there).
    if (doAssetPublish && !targetFailureReason) {
      try {
        const itemNames = [
          ...[...input.site.pages.keys()].map(n => `pages/${n}`),
          ...[...input.site.fragments.keys()].map(n => `fragments/${n}`),
        ]
        const assetResult = await publishAssets({
          sourceRoot: input.sourceRoot,
          targetRoot,
          itemNames,
          skipAssets: input.skipAssets,
          skipManifests: input.skipManifests,
        })
        if (!assetResult.ok) {
          targetFailureReason = `asset publish failed: missing ${assetResult.missing.join(', ')}`
        } else {
          targetFilesWritten += assetResult.copiedFiles
        }
      } catch (err) {
        targetFailureReason = `asset publish threw: ${err instanceof Error ? err.message : String(err)}`
      }
    }

    // If asset publish failed, skip per-item renders for this target —
    // would emit broken pages. Continue with next target (Q4 fail-soft).
    if (targetFailureReason) {
      const failedResult: PublishTargetResult = {
        name: targetName,
        failed: true,
        failureReason: targetFailureReason,
        filesWritten: targetFilesWritten,
        filesRemoved: targetFilesRemoved,
      }
      allTargets.push(failedResult)
      input.onProgress?.({ kind: 'target-done', result: failedResult })
      continue
    }

    // Step 10 (force) — a forced publish rebuilds the target's
    // dependency indices from the items it writes.
    if (input.force) {
      try {
        await wipeDepIndices(targetStorage)
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`publishRun: dependency index wipe failed for ${targetName}: ${err}`)
      }
      // The wipe dropped every item's edges. An item that fails, or that a
      // crash keeps the run from reaching, would keep its old hash sidecar
      // and be skipped as unchanged by the next publish; clearing the
      // sidecars now makes that publish redo it. Items that succeed write a
      // new one.
      await mapLimit(input.items, async ref => {
        const dir = `${ref.kind === 'page' ? 'pages' : 'fragments'}/${ref.name}`
        try {
          await removeHashSidecar(targetStorage, dir, ref.locale)
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn(`publishRun: couldn't clear the hash sidecar of ${dir} on ${targetName}: ${err}`)
        }
      })
    }

    for (const ref of input.items) {
      // Compute per-item hash from caller-supplied map OR templateInfos.
      let manifestHash = input.itemHashes?.get(itemKey(ref))
      if (!manifestHash && input.templateInfos) {
        const localizedItem =
          ref.locale === undefined
            ? undefined
            : ref.kind === 'page'
              ? input.site.pageLocales.get(ref.name)?.locales.get(ref.locale)
              : input.site.fragmentLocales.get(ref.name)?.locales.get(ref.locale)
        const itemForHash =
          localizedItem ?? (ref.kind === 'page' ? input.site.pages : input.site.fragments).get(ref.name)
        if (itemForHash) {
          // Must match compareTargets: every fragment an item bakes into
          // its output counts; an ESI page's top-level refs don't.
          manifestHash = hashManifest(itemForHash, {
            templateHashes,
            fragmentHashes: fragmentHashes(ref.locale),
            topLevelFragmentsComposedAtRequest: ref.kind === 'page' && targetType !== 'static',
            assetHashes,
          })
        }
      }
      const itemTarget: PublishTarget = manifestHash ? { ...target, manifestHash } : target

      // Compute mode for the progress event before invoking; the
      // wrappers compute it again (cheap pure fn) — emit-side
      // mirrors what publishItemCore will receive.
      const itemForMode = (ref.kind === 'page' ? input.site.pages : input.site.fragments).get(ref.name)
      const mode: PublishRenderMode = itemForMode
        ? ref.kind === 'page'
          ? resolvePageRenderMode(itemForMode, targetType)
          : resolveFragmentRenderMode(itemForMode)
        : ref.kind === 'page'
          ? resolvePageRenderMode({}, targetType)
          : 'fragment-rendered'

      input.onProgress?.({ kind: 'item-start', item: ref, target: targetName, mode })

      const result =
        ref.kind === 'page'
          ? await publishPage({
              name: ref.name,
              locale: ref.locale,
              site: input.site,
              sourceRoot: input.sourceRoot,
              target: itemTarget,
            })
          : await publishFragment({
              name: ref.name,
              locale: ref.locale,
              site: input.site,
              sourceRoot: input.sourceRoot,
              target: itemTarget,
            })

      allItems.push(result)
      targetItemResults.push(result)
      input.onProgress?.({ kind: 'item-done', result, target: targetName })

      if (result.ok) {
        targetFilesWritten += result.files
        targetFilesRemoved += result.removed
      }
    }

    // Step 11 — site manifest emit (`site.json` snapshot at target root).
    if (doSiteManifest) {
      try {
        await publishSiteManifest(input.sourceRoot, targetStorage, input.site)
        targetFilesWritten++
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`publishRun: publishSiteManifest failed for ${targetName}: ${err}`)
      }
    }

    // Step 12 — cache purge (fire-and-forget; doesn't block run).
    // Today: caller fires it after publishRun returns (the strategy
    // is on input but we don't yet auto-dispatch; future cut wires
    // per-target purge against the target config's purge strategy).
    // input.purgeStrategy reserved for that future wiring.

    const targetResult: PublishTargetResult = {
      name: targetName,
      // Per-target fail = ALL items for this target failed (per Q4 lock).
      // Empty items list = not failed (no work attempted on this target).
      failed: targetItemResults.length > 0 && targetItemResults.every(r => !r.ok),
      filesWritten: targetFilesWritten,
      filesRemoved: targetFilesRemoved,
    }
    allTargets.push(targetResult)
    input.onProgress?.({ kind: 'target-done', result: targetResult })
  }

  // Step 17 — aggregate. ok = every item AND every target succeeded.
  const result: PublishRunResult = {
    ok: allItems.every(i => i.ok) && allTargets.every(t => !t.failed),
    items: allItems,
    targets: allTargets,
  }
  input.onProgress?.({ kind: 'run-done', result })
  return result
}

/**
 * Read the source manifests for the published items so the history
 * revision captures the content the publish wrote. Locale variants
 * resolve to their own manifest (`page.fr.json`). An item missing on
 * the source is skipped — the snapshot stays as-was for it.
 */
async function collectItemsForHistory(
  sourceRoot: ContentRoot,
  items: readonly PublishItemRef[],
): Promise<WrittenItem[]> {
  const out: WrittenItem[] = []
  for (const ref of items) {
    const base = ref.kind === 'page' ? 'page' : 'fragment'
    const key = `${ref.kind === 'page' ? 'pages' : 'fragments'}/${ref.name}/${localeFilename(base, ref.locale ?? null)}`
    try {
      const content = await sourceRoot.storage.readFile(sourceRoot.path(key))
      out.push({ path: key, content })
    } catch {
      // Item missing on source (unusual — publish normally reads from
      // source manifests). Skip; snapshot stays as-was for this item.
    }
  }
  return out
}
