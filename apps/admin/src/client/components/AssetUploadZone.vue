<script setup lang="ts">
/**
 * Asset upload zone — drag-and-drop + file input. Emits nothing; enqueues
 * files directly into the upload store. On a successful upload the list
 * store is refreshed so the new asset appears in the grid.
 *
 * For v1, the name derives from the filename (extension stripped, slugified
 * lowercase). Authors can rename after upload in the wide rollout.
 * Alt text at upload is skipped for v1; authors edit alt from the detail
 * pane. Rationale: the slice validates the pipeline; the design-doc's
 * "prompt for alt at upload" UX lands with the wide rollout.
 */
import { Upload } from '@lucide/vue'
import { computed, ref, watch } from 'vue'
import { suggestAlt, updateAssetMetadata, type SuggestAltResult } from '../api/assets.js'
import { useAssetsUploadStore } from '../stores/assetsUpload.js'
import { useAssetsUploadPromptStore } from '../stores/assetsUploadPrompt.js'
import { useAssetsListStore } from '../stores/assetsList.js'
import { useLocaleStore } from '../stores/locale.js'
import { languageName } from '../utils/languageName.js'
import { useActiveTargetStore } from '../stores/activeTarget.js'

const uploads = useAssetsUploadStore()
const list = useAssetsListStore()
const promptStore = useAssetsUploadPromptStore()
const locale = useLocaleStore()

/** The default language's name, shown on the row's alt field only while another language is active. */
const defaultLanguageLabel = computed(() =>
  locale.effectiveLocale && locale.defaultLocale ? languageName(locale.defaultLocale) : null,
)
const activeTarget = useActiveTargetStore()

/**
 * Per-upload-entry alt state. Keyed by `entry.id` so multiple successful
 * uploads can hold independent in-flight alt values. The text input
 * commits on blur (PATCH the asset); the checkbox commits on change.
 *
 * Three-state alt is honored at commit time — empty string + decorative
 * checked → "" (decorative); empty string + unchecked → null (unset);
 * non-empty text + unchecked → meaningful description.
 */
const altText = ref<Map<string, string>>(new Map())
const altDecorative = ref<Map<string, boolean>>(new Map())
/**
 * The alt each row last saved. No entry until a save succeeds: the asset
 * may already have an alt the row doesn't show, kept from the file it replaced.
 */
const altSaved = new Map<string, string | null>()
/** The latest alt each row is still saving. */
const altSaving = new Map<string, { alt: string | null }>()

function altValueFor(id: string): string {
  return altText.value.get(id) ?? ''
}
function altDecorativeFor(id: string): boolean {
  return altDecorative.value.get(id) ?? false
}

const fileInput = ref<HTMLInputElement | null>(null)
const isDragging = ref(false)

function openFilePicker(): void {
  fileInput.value?.click()
}

function onFilesPicked(event: Event): void {
  const input = event.target as HTMLInputElement
  void enqueueFiles(input.files)
  // Reset the input so the same file can be re-picked
  input.value = ''
}

function onDrop(event: DragEvent): void {
  event.preventDefault()
  isDragging.value = false
  void enqueueFiles(event.dataTransfer?.files ?? null)
}

function onDragOver(event: DragEvent): void {
  event.preventDefault()
  isDragging.value = true
}

function onDragLeave(): void {
  isDragging.value = false
}

async function enqueueFiles(files: FileList | null): Promise<void> {
  if (!files) return
  for (const file of Array.from(files)) {
    const name = deriveName(file.name)
    await routeUpload(file, name)
  }
}

/**
 * Decide whether this upload goes to the default asset or to a locale
 * override. Three cases:
 *
 *   1. Active locale = default (or i18n disabled) → default upload (unchanged)
 *   2. Active locale != default + no name collision → default upload (uploading
 *      a brand-new asset always creates the default; the design-doc rule is
 *      "first upload establishes the asset's identity; locale overrides come
 *      after")
 *   3. Active locale != default + collision → prompt the user
 */
async function routeUpload(file: File, name: string): Promise<void> {
  const activeLocale = locale.activeLocale
  const defaultLocale = locale.defaultLocale
  const overrideLocale = locale.effectiveLocale

  // Case 1 + 2: no override locale OR no collision → default upload.
  if (overrideLocale === null) {
    uploads.enqueue(file, name, null)
    return
  }
  const collision = list.assets.some(a => a.name === name)
  if (!collision) {
    uploads.enqueue(file, name, null)
    return
  }

  // Case 3: ask the user.
  const choice = await promptStore.prompt({
    file,
    name,
    locale: overrideLocale,
    defaultLocaleLabel: defaultLocale ?? undefined,
    activeLocaleLabel: activeLocale ?? overrideLocale,
  })
  if (choice === 'cancel') return
  if (choice === 'replace-default') {
    uploads.enqueue(file, name, null)
    return
  }
  uploads.enqueueLocaleBytes(file, name, { locale: overrideLocale })
}

/** Slugify a filename into an asset name (lowercase, dashes). */
function deriveName(filename: string): string {
  const stem = filename.replace(/\.[^.]+$/, '')
  return (
    stem
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'asset'
  )
}

// Refresh the list when any upload completes successfully. The watcher
// fires every time an entry transitions to 'success'; the list store
// dedupes concurrent refreshes itself.
watch(
  () =>
    uploads.uploads
      .filter(u => u.status === 'success')
      .map(u => u.id)
      .join(','),
  (current, previous) => {
    if (current !== previous && current.length > 0) {
      void list.refresh()
    }
  },
)

/**
 * Persist alt for a successfully-uploaded entry. Called on blur of the
 * text input. Three-state semantics:
 *   - decorative checkbox checked → alt: '' (regardless of input value)
 *   - input non-empty             → alt: value (after trim)
 *   - input empty + not decorative → alt: null, clearing what the row saved
 *
 * Leaving the field as it was sends nothing.
 *
 * On error the inline state retains the user's input so they can retry;
 * we surface the failure via a console warning for now (toast surface
 * is a follow-up).
 */
async function onAltBlur(event: Event, id: string, assetName: string): Promise<void> {
  const input = event.target as HTMLInputElement
  const raw = input.value.trim()
  altText.value.set(id, raw)
  if (altDecorativeFor(id)) return // decorative wins; the blur is a no-op
  const alt = raw === '' ? null : raw
  const saving = altSaving.get(id)
  if (alt === (saving ? saving.alt : (altSaved.get(id) ?? null))) return
  await commitAlt(id, assetName, alt)
}

async function onDecorativeChange(event: Event, id: string, assetName: string): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  altDecorative.value.set(id, checked)
  if (checked) {
    await commitAlt(id, assetName, '')
  } else {
    // Toggling off reverts to whatever the input currently holds. If
    // empty, alt becomes null (unset); if filled, becomes the text.
    const text = altValueFor(id)
    await commitAlt(id, assetName, text === '' ? null : text)
  }
}

async function commitAlt(id: string, assetName: string, alt: string | null): Promise<void> {
  const request = { alt }
  altSaving.set(id, request)
  try {
    await updateAssetMetadata(assetName, { alt })
    altSaved.set(id, alt)
    await list.refresh()
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`Failed to update alt for ${assetName}:`, err)
  } finally {
    if (altSaving.get(id) === request) altSaving.delete(id)
  }
}

/**
 * Per-upload-entry AI-suggestion state.
 *
 *   - `aiPending`: true while a suggest call is in-flight; controls
 *     the "✨ generating…" indicator
 *   - `aiSuggested`: true once a suggestion has arrived AND the
 *     author hasn't typed over it; controls the "✨ AI suggested"
 *     hint label
 *   - `aiAborts`: per-entry AbortController so typing into the
 *     input cancels the in-flight suggestion (author intent wins)
 *   - `aiRefusalReasons`: when the model declines, surface the
 *     reason near the input so the author understands the empty state
 */
const aiPending = ref<Map<string, boolean>>(new Map())
const aiSuggested = ref<Map<string, boolean>>(new Map())
const aiRefusalReasons = ref<Map<string, string>>(new Map())
const aiAborts = new Map<string, AbortController>()

function aiPendingFor(id: string): boolean {
  return aiPending.value.get(id) ?? false
}
function aiSuggestedFor(id: string): boolean {
  return aiSuggested.value.get(id) ?? false
}
function aiRefusalFor(id: string): string | null {
  return aiRefusalReasons.value.get(id) ?? null
}

/**
 * Fire an AI suggestion for the given upload entry. Pre-fills the
 * alt input and commits to the server (matches "alt fills itself"
 * promise). Author can edit + blur to overwrite. Refusals leave the
 * input empty and surface the reason inline.
 */
async function autoSuggestAlt(id: string, assetName: string): Promise<void> {
  const controller = new AbortController()
  aiAborts.set(id, controller)
  aiPending.value.set(id, true)
  let result: SuggestAltResult | null = null
  try {
    // The row fills the default alt, so the suggestion is in the default language (M4).
    result = await suggestAlt(assetName, locale.defaultLocale ?? undefined, controller.signal)
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      // User typed over the suggestion before it arrived. Silent abort.
      return
    }
    // 503/502 etc. — the adapter is configured but the call failed.
    // Don't pre-fill; leave the author to type manually. No toast in
    // this commit; library-card no-alt badge surfaces the unset state.
    // eslint-disable-next-line no-console
    console.warn(`AI alt suggestion failed for ${assetName}:`, err)
    return
  } finally {
    aiPending.value.set(id, false)
    aiAborts.delete(id)
  }

  if (!result) return
  if (result.refused) {
    aiRefusalReasons.value.set(id, result.refusalReason ?? 'Model declined')
    return
  }
  // Pre-fill the local input AND commit to the server. Local input
  // value updates instantly; commit sends the PATCH so subsequent
  // page loads see the suggestion as the asset's alt.
  altText.value.set(id, result.text)
  aiSuggested.value.set(id, true)
  await commitAlt(id, assetName, result.text)
}

/**
 * Watch successful uploads and auto-fire AI suggestion when:
 *   1. The active target has `altText.available && altText.auto`
 *   2. The upload was a default asset (locale-bytes overrides
 *      inherit alt from default; per-locale alt is a future surface)
 *   3. The MIME is an image (vision adapters only)
 *
 * Idempotent: tracks fired entries via aiSuggested/aiPending so
 * watcher re-runs don't double-fire.
 */
watch(
  () => uploads.uploads.filter(u => u.status === 'success').map(u => u.id),
  (ids, prev) => {
    const previousSet = new Set(prev ?? [])
    const newIds = ids.filter(id => !previousSet.has(id))
    if (newIds.length === 0) return

    const cap = activeTarget.activeTarget?.altText
    if (!cap?.available || !cap.auto) return

    for (const id of newIds) {
      const entry = uploads.uploads.find(u => u.id === id)
      if (!entry) continue
      if (entry.kind !== 'default') continue
      if (!(entry.file.type ?? '').startsWith('image/')) continue
      // Skip if we've already fired or are about to.
      if (aiPendingFor(id) || aiSuggestedFor(id)) continue
      void autoSuggestAlt(id, entry.name)
    }
  },
)

/**
 * Cancel an in-flight AI suggestion when the author starts typing
 * into the alt input — author intent wins over AI. Also clear the
 * "AI suggested" hint so the author's edits aren't tagged as AI
 * output.
 */
function onAltInput(id: string): void {
  const controller = aiAborts.get(id)
  if (controller && !controller.signal.aborted) {
    controller.abort()
    aiAborts.delete(id)
    aiPending.value.set(id, false)
  }
  // The author is now driving — drop the "AI suggested" hint.
  if (aiSuggestedFor(id)) {
    aiSuggested.value.set(id, false)
  }
}
</script>

<template>
  <div
    :class="['upload-zone', { dragging: isDragging }]"
    data-testid="asset-upload-zone"
    @click="openFilePicker"
    @drop="onDrop"
    @dragover="onDragOver"
    @dragleave="onDragLeave">
    <Upload class="upload-zone-icon" aria-hidden="true" />
    <span>Drop files or click to upload</span>
    <input
      ref="fileInput"
      type="file"
      multiple
      accept="image/jpeg,image/png"
      data-testid="asset-upload-input"
      @change="onFilesPicked" />
  </div>

  <div v-if="uploads.uploads.length > 0" class="upload-list" data-testid="asset-upload-list">
    <div v-for="entry in uploads.uploads" :key="entry.id" class="upload-entry" :data-testid="`upload-${entry.id}`">
      <div class="upload-entry-head">
        <span class="upload-name">{{ entry.name }}</span>
        <span class="upload-status" :data-status="entry.status">
          <template v-if="entry.status === 'queued'">Queued</template>
          <template v-else-if="entry.status === 'uploading'">Uploading…</template>
          <template v-else-if="entry.status === 'success'">Done</template>
          <template v-else>
            <span class="upload-error">{{ entry.errorMessage ?? 'Failed' }}</span>
          </template>
        </span>
      </div>
      <!--
        Inline alt entry — only for successful image uploads of the
        default asset. It always fills the default alt, whatever language
        is active; other languages' alt is edited in the detail pane
        (design-media.md M4). Non-blocking: author can fill alt now or
        close the library and resolve later via the detail-pane editor.
      -->
      <div
        v-if="
          entry.status === 'success' && entry.kind === 'default' && (entry.file.type ?? '').startsWith('image/')
        "
        class="upload-entry-alt"
        :data-testid="`upload-${entry.id}-alt`">
        <p v-if="defaultLanguageLabel" class="upload-entry-alt-language" :data-testid="`upload-${entry.id}-alt-language`">
          Alt text ({{ defaultLanguageLabel }})
        </p>
        <div class="upload-entry-alt-row">
          <input
            type="text"
            placeholder="Alt text (describe the image for accessibility)"
            :value="altValueFor(entry.id)"
            :disabled="altDecorativeFor(entry.id)"
            :data-testid="`upload-${entry.id}-alt-input`"
            @input="onAltInput(entry.id)"
            @blur="onAltBlur($event, entry.id, entry.name)" />
          <label class="upload-entry-decorative">
            <input
              type="checkbox"
              :checked="altDecorativeFor(entry.id)"
              :data-testid="`upload-${entry.id}-alt-decorative`"
              @change="onDecorativeChange($event, entry.id, entry.name)" />
            Decorative
          </label>
        </div>
        <p
          v-if="aiPendingFor(entry.id)"
          class="upload-entry-ai-state"
          :data-testid="`upload-${entry.id}-ai-pending`">
          ✨ Generating alt suggestion…
        </p>
        <p
          v-else-if="aiSuggestedFor(entry.id)"
          class="upload-entry-ai-state"
          :data-testid="`upload-${entry.id}-ai-suggested`">
          ✨ AI suggested — edit or accept
        </p>
        <p
          v-else-if="aiRefusalFor(entry.id)"
          class="upload-entry-ai-refusal"
          :data-testid="`upload-${entry.id}-ai-refused`">
          ✨ AI declined — please write alt manually
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.upload-zone {
  border: 2px dashed var(--color-border);
  border-radius: 8px;
  padding: 1.5rem;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  cursor: pointer;
  color: var(--color-muted);
  transition: border-color 120ms, background-color 120ms;
}

.upload-zone:hover,
.upload-zone.dragging {
  border-color: var(--color-primary);
  background: var(--color-hover-bg);
}

.upload-zone-icon {
  inline-size: 1rem;
  block-size: 1rem;
  flex-shrink: 0;
}

.upload-zone input[type='file'] {
  display: none;
}

.upload-list {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  font-size: 0.875rem;
}

.upload-entry {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.375rem 0.5rem;
  border-radius: 4px;
  background: var(--color-hover-bg);
}

.upload-entry-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
}

.upload-status[data-status='error'] {
  color: var(--color-danger);
}

.upload-status[data-status='success'] {
  color: var(--color-success);
}

.upload-entry-alt {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.upload-entry-alt-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.upload-entry-alt input[type='text'] {
  flex: 1;
  font: inherit;
  padding: 0.25rem 0.5rem;
  border: 1px solid var(--color-input-border);
  border-radius: 4px;
  background: var(--color-input-bg);
  color: var(--color-fg);
}

.upload-entry-alt input[type='text']:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.upload-entry-decorative {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.75rem;
  color: var(--color-muted);
  white-space: nowrap;
}

.upload-entry-alt-language {
  margin: 0;
  font-size: 0.75rem;
  color: var(--color-muted);
}

.upload-entry-ai-state {
  margin: 0;
  font-size: 0.75rem;
  color: var(--color-muted);
  font-style: italic;
}

.upload-entry-ai-refusal {
  margin: 0;
  font-size: 0.75rem;
  color: var(--color-warn);
  font-style: italic;
}
</style>
