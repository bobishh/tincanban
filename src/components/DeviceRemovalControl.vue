<script setup lang="ts">
import { computed, ref } from "vue"
import DialogWindow from "./DialogWindow.vue"

type Workspace = { id: string; title: string }

const props = defineProps<{
  personId: string
  deviceId: string
  name: string
  activeWorkspaceId?: string
  removableDeviceWorkspaces: (personId: string, deviceId: string) => Promise<Workspace[]>
  removeDevice: (personId: string, deviceId: string, workspaceIds: string[]) => Promise<void>
}>()

const open = ref(false)
const reviewing = ref(false)
const removing = ref(false)
const error = ref("")
const workspaces = ref<Workspace[]>([])
const workspaceId = ref<string>()
const scope = ref<"current" | "all">("current")
const current = computed(() => workspaces.value.find(workspace => workspace.id === workspaceId.value))
const selected = computed(() => scope.value === "all" ? workspaces.value : current.value ? [current.value] : [])
const busy = computed(() => reviewing.value || removing.value)

async function review() {
  if (busy.value) return
  workspaceId.value = props.activeWorkspaceId
  open.value = true
  reviewing.value = true
  workspaces.value = []
  error.value = ""
  try {
    workspaces.value = await props.removableDeviceWorkspaces(props.personId, props.deviceId)
    scope.value = current.value ? "current" : "all"
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Could not check browser access"
  } finally {
    reviewing.value = false
  }
}

async function confirm() {
  if (busy.value || !selected.value.length) return
  removing.value = true
  error.value = ""
  try {
    await props.removeDevice(props.personId, props.deviceId, selected.value.map(workspace => workspace.id))
    open.value = false
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Could not revoke browser access"
  } finally {
    removing.value = false
  }
}
</script>

<template>
  <div>
    <button class="button button-danger" type="button" @click="review">Revoke browser access</button>
    <DialogWindow v-if="open" :window-id="`device-removal:${personId}:${deviceId}`" :workspace-id="workspaceId ?? 'local'"
      :title="`Revoke access for ${name}?`" aria-label="Confirm browser access revocation" :busy="busy" @close="open = false">
      <section class="dialog dialog-window-content">
        <p>All tabs using this browser profile lose access to the selected boards. Existing local copies stay on that browser.</p>
        <div class="scope-review">
          <p v-if="reviewing" role="status">Checking which boards you can manage…</p>
          <template v-else-if="workspaces.length">
            <fieldset v-if="current && workspaces.length > 1" :disabled="removing">
              <legend>Boards to revoke access to</legend>
              <label><input v-model="scope" type="radio" value="current"> Only this board</label>
              <label><input v-model="scope" type="radio" value="all"> All eligible boards</label>
            </fieldset>
            <ul aria-label="Boards affected"><li v-for="workspace in selected" :key="workspace.id">{{ workspace.title }}</li></ul>
          </template>
          <p v-else-if="!error" role="status">You have no boards where you can revoke this browser’s access.</p>
          <p v-if="error" class="sync-error" role="alert">{{ error }}</p>
        </div>
        <div class="dialog-actions">
          <button v-if="selected.length" class="button button-danger" type="button" :disabled="busy" @click="confirm">{{ removing ? 'Revoking…' : 'Confirm revocation' }}</button>
          <button v-if="!reviewing && (error || !selected.length)" class="button" type="button" :disabled="busy" @click="review">Retry review</button>
          <button class="button" type="button" :disabled="busy" @click="open = false">Cancel</button>
        </div>
      </section>
    </DialogWindow>
  </div>
</template>

<style scoped>
label { display: block; margin: var(--space-2) 0; }
.scope-review { min-block-size: 4rem; }
ul { padding-inline-start: var(--space-5); }
</style>
