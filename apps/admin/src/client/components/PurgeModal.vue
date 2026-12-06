<!--
  PurgeModal — confirms "Delete permanently" on an archived page or
  fragment (design-soft-delete.md Q4). Opens when the archive store is
  in `purge-confirming`; a 409 DELETE_BLOCKED hands over to
  PurgeBlockedModal, which also carries the force-delete option. Any
  other refusal (a 403, a NOT_ARCHIVED 409) stays here with its message.
-->
<script setup lang="ts">
import { Trash2 } from '@lucide/vue'
import { computed } from 'vue'
import Dialog from './ui/Dialog.vue'
import Button from './ui/Button.vue'
import { useArchiveStore } from '../stores/archive.js'
import { useLeavePurgedItem } from '../composables/useLeavePurgedItem.js'

const archive = useArchiveStore()
const leavePurgedItem = useLeavePurgedItem()

const isOpen = computed(() => archive.dialogVariant === 'purge-confirm')
const item = computed(() => archive.item)
const busy = computed(() => archive.status === 'purging')

async function handleConfirm() {
  const ok = await archive.confirmPurge()
  if (ok) await leavePurgedItem()
}

function handleCancel() {
  if (busy.value) return
  archive.close()
}
</script>

<template>
  <Dialog
    :visible="isOpen"
    @update:visible="handleCancel"
    modal
    :closable="!busy"
    :header="`Delete ${item?.kind ?? ''} ${item?.name ? `&quot;${item.name}&quot;` : ''} permanently?`"
    :style="{ width: '30rem' }"
  >
    <div class="purge-content" data-testid="purge-modal">
      <p class="purge-explainer">
        This deletes the archived {{ item?.kind }} <code>{{ item?.name }}</code> and its files. It can't be
        restored from the archive afterwards.
      </p>
      <p v-if="archive.errorMessage" class="purge-error" role="alert" data-testid="purge-error">
        {{ archive.errorMessage }}
      </p>
    </div>

    <template #footer>
      <Button label="Cancel" severity="secondary" text :disabled="busy" data-testid="purge-cancel" @click="handleCancel" />
      <Button
        label="Delete permanently"
        :icon="Trash2"
        :loading="busy"
        severity="danger"
        data-testid="purge-confirm"
        @click="handleConfirm"
      />
    </template>
  </Dialog>
</template>

<style scoped>
.purge-content { display: flex; flex-direction: column; gap: 1rem; }
.purge-explainer { font-size: 0.875rem; color: var(--color-muted); margin: 0; }
.purge-explainer code { font-family: var(--font-mono); background: var(--color-hover-bg); padding: 0 0.25rem; border-radius: 2px; }
.purge-error { color: var(--color-danger-fg); font-size: 0.875rem; margin: 0; }
</style>
