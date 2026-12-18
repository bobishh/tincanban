<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from "vue"
import DialogWindow from "./DialogWindow.vue"
import { fromBase64Url } from "../domain/identityCrypto"
import type { LocalProfile } from "../domain/identity"
import { readLocal, writeLocal } from "../localDb"
import { createAutomationConnection, parseAutomationConnectionRequest,
  type AutomationConnectionRequest, type ResolvedAutomationConnection } from "../app/automationConnection"
import type { AutomationInstanceReadInput, AutomationInstanceRelay } from "../app/automationInstanceClient"
import { createOwnerRequest } from "../app/automationClient"
import type { AutomationWorkerIdentity, AutomationConfiguration, automationBoardDescription } from "../app/automation"

type BoardDescription = ReturnType<typeof automationBoardDescription>
const props = defineProps<{
  ready: boolean; workspaceId: string; boards: { id: string; title: string }[]
  profile: LocalProfile | null
  describe: (workspaceId: string, configuration: AutomationConfiguration, target?: AutomationInstanceReadInput) => Promise<BoardDescription>
  prepareServiceAccess: (target: AutomationInstanceReadInput, relay: AutomationInstanceRelay,
    fingerprint: string, ensureCurrent: () => void) => Promise<{ packet: string; identity: AutomationWorkerIdentity }>
  registerServiceAccess: (identity: AutomationWorkerIdentity, packet: unknown, ensureCurrent: () => void) => Promise<void>
  exportPacket: (identity: AutomationWorkerIdentity, workspaceId: string, fingerprint: string, configuration: AutomationConfiguration, inboxColumnId?: string) => Promise<string>
}>()
const emit = defineEmits<{ signIn: [] }>()
const request = shallowRef<AutomationConnectionRequest>()
const resolved = shallowRef<ResolvedAutomationConnection>()
const description = shallowRef<BoardDescription>()
const existingTarget = computed<AutomationInstanceReadInput | undefined>(() => {
  const connection = resolved.value
  if (connection?.existing) return { ...connection.existing, integrationId: connection.integrationId,
    definitionId: connection.integrationId, origin: connection.automationOrigin }
  return undefined
})
const selected = ref(props.workspaceId), pending = ref(false), loading = ref(true), error = ref("")
const privateTasks = computed(() => resolved.value?.configuration.type === "private-task")
const inboxColumnId = ref("")
const inbox = computed(() => description.value?.inboxes.find(column => column.id === inboxColumnId.value))
const fingerprint = computed(() => privateTasks.value ? inbox.value?.fingerprint : description.value?.fingerprint)
const ownerMatches = computed(() => props.profile?.identity.personId === request.value?.owner_person_id)
const canApprove = computed(() => props.ready && ownerMatches.value && Boolean(fingerprint.value && resolved.value) && !pending.value && !loading.value)
const message = (cause: unknown) => cause instanceof Error ? cause.message : "Automation connection is unavailable. Retry the same request."
function close() { window.location.assign("/") }

function client(approval?: { profile: LocalProfile; fingerprint: string }) {
  if (!request.value) throw new Error("Open this connection from Reflux")
  const captured = request.value
  const store = (key: string) => ({ load: () => readLocal(key), save: (value: string) => writeLocal(key, value) })
  const stateKey = `tincanban.automation-approval.v1.${captured.owner_person_id}.${captured.intent_id}`
  const ensureCurrent = () => {
    if (!approval) return
    const current = props.profile
    if (current?.identity.personId !== approval.profile.identity.personId ||
        current.device.deviceId !== approval.profile.device.deviceId || current.certificate.signature !== approval.profile.certificate.signature) {
      throw new Error("Identity changed during automation approval")
    }
  }
  return createAutomationConnection({ request: captured, reviewed: resolved.value,
    store: store(stateKey),
    ensureCurrent,
    registerServiceAccess: (identity, packet) => props.registerServiceAccess(identity, packet, ensureCurrent),
    existing: {
      // Resuming an older issuer-bound packet would skip the workspace membership approval.
      store: target => store(`tincanban.automation-participant-approval.v1.${captured.owner_person_id}.${target.integrationId}`),
      prepare: (target, relay) => {
        if (!approval) throw new Error("Approve access before exporting")
        return props.prepareServiceAccess(target, relay, approval.fingerprint, ensureCurrent)
      },
      activate: async (target, relay, packet) => {
        if (!approval) throw new Error("Approve access before activation")
        const { activateExistingAutomation } = await import("../app/automationInstanceClient")
        await activateExistingAutomation(approval.profile, { ...target, packet, adoptLegacy: false }, { relay, ensureCurrent })
      },
    },
    sign: async input => {
      if (!approval) throw new Error("Approve access before signing")
      return createOwnerRequest(approval.profile, input)
    },
    exportPacket: (identity, workspaceId) => {
      if (!approval) throw new Error("Approve access before exporting")
      if (!resolved.value) throw new Error("Connection configuration unavailable")
      return props.exportPacket(identity, workspaceId, approval.fingerprint, resolved.value.configuration, inbox.value?.id)
    } })
}

async function load() {
  loading.value = true
  error.value = ""
  try {
    const current = new URL(location.href)
    const encoded = new URLSearchParams(current.hash.slice(1)).get("request")
    if (encoded) {
      if (encoded.length > 12_000) throw new Error("Automation connection request is too large")
      request.value = parseAutomationConnectionRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(encoded))))
      await writeLocal(`tincanban.automation-intent.v1.${request.value.intent_id}`, JSON.stringify(request.value))
      current.hash = ""
      current.search = new URLSearchParams({ intent: request.value.intent_id }).toString()
      history.replaceState(history.state, "", current)
    } else {
      const id = current.searchParams.get("intent")
      if (!id || !/^[0-9a-f-]{36}$/iu.test(id)) throw new Error("Open this connection from Reflux")
      request.value = parseAutomationConnectionRequest(JSON.parse(await readLocal(`tincanban.automation-intent.v1.${id}`) ?? "null"))
    }
    resolved.value = await client().resolve()
    if (existingTarget.value) selected.value = existingTarget.value.workspaceId
    if (props.ready && ownerMatches.value) await selectBoard()
  } catch (cause) { error.value = message(cause) }
  finally { loading.value = false }
  if (existingTarget.value && !error.value) await submitApproval(true)
}
async function selectBoard() {
  description.value = undefined
  inboxColumnId.value = ""
  pending.value = true
  error.value = ""
  try {
    if (!resolved.value) throw new Error("Connection configuration unavailable")
    const board = await props.describe(selected.value, resolved.value.configuration, existingTarget.value)
    description.value = board
    if (existingTarget.value) inboxColumnId.value = board.inboxes.find(column => column.fingerprint === board.fingerprint)?.id ?? ""
  }
  catch (cause) { error.value = message(cause) }
  finally { pending.value = false }
}
async function submitApproval(resumeOnly = false) {
  const profile = props.profile, approved = fingerprint.value
  if (!profile || !approved || !canApprove.value) return
  pending.value = true
  error.value = ""
  try {
    const connection = client({ profile, fingerprint: approved })
    const submit = resumeOnly ? connection.resume : connection.approve
    const returnTo = await submit(profile.identity.personId, selected.value, approved)
    if (returnTo) location.assign(returnTo)
  } catch (cause) { error.value = message(cause) }
  finally { pending.value = false }
}
async function decline() {
  if (pending.value) return
  pending.value = true
  try { location.assign(await client().decline()) }
  catch (cause) { error.value = message(cause); pending.value = false }
}
onMounted(load)
</script>

<template>
  <DialogWindow window-id="automation-connection" :workspace-id="workspaceId" title="Authorize automation" :busy="pending" @close="close">
    <section class="dialog dialog-window-content automation-connection ui-stack">
      <p v-if="loading" role="status">Loading connection…</p>
      <template v-else-if="resolved">
        <h2>{{ resolved.workflowTitle }}</h2>
        <p class="dialog-copy">Requested by {{ request?.reflux_origin }}</p>
        <p v-if="privateTasks">Choose a private board and the column where new tasks should appear.</p>
        <template v-else>
          <p>Sources: {{ (resolved.configuration.parameters.sources as string[]).join(', ') }}</p>
          <p>Automatically processes website submissions and application emails within the access approved below.</p>
        </template>
        <template v-if="ownerMatches">
          <div class="automation-board-label">
            <label for="automation-connection-board">Board</label>
            <select id="automation-connection-board" v-model="selected" :disabled="pending || !ready || Boolean(existingTarget)" @change="selectBoard">
              <option v-for="board in boards" :key="board.id" :value="board.id">{{ board.title }}</option>
            </select>
          </div>
          <div v-if="description" class="automation-access ui-stack">
            <div v-if="privateTasks" class="automation-board-label">
              <label for="automation-inbox">Inbox column</label>
              <select id="automation-inbox" v-model="inboxColumnId" :disabled="pending || Boolean(existingTarget)">
                <option disabled value="">Choose a column</option>
                <option v-for="column in description.inboxes" :key="column.id" :value="column.id">{{ column.title }}</option>
              </select>
            </div>
            <p><strong>Read:</strong> Entire workspace, including its documents.</p>
            <p v-if="privateTasks"><strong>Write:</strong> Create tasks in {{ inbox?.title ?? 'the selected column' }} only.</p>
            <template v-else>
              <p><strong>Write:</strong> Create and update job cards in {{ description.columns.join(', ') }}; send summaries on your behalf in workspace chat, marked Automation.</p>
              <p><strong>Fields:</strong> {{ description.fields.join(', ') }}.</p>
            </template>
            <p class="dialog-copy">Access continues until withdrawn. The executor refreshes its connection automatically.</p>
          </div>
        </template>
        <template v-else>
          <p>Sign in with the Identity that owns this workflow to choose a board.</p>
          <button type="button" class="button" @click="emit('signIn')">Sign in</button>
        </template>
      </template>
      <p v-if="error" role="alert" class="notice notice-error">{{ error }}</p>
      <div class="dialog-actions">
        <button class="button button-quiet" type="button" :disabled="pending || !request" @click="decline">Decline</button>
        <button v-if="!resolved && !loading" class="button button-quiet" type="button" @click="load">Retry</button>
        <button v-if="ownerMatches" class="button" type="button" :disabled="!canApprove" @click="submitApproval()">{{ pending ? 'Authorizing…' : 'Authorize automation' }}</button>
      </div>
    </section>
  </DialogWindow>
</template>

<style scoped>
.automation-connection { max-width: 44rem; }
.automation-board-label { display: grid; gap: var(--space-2); }
.automation-access p { margin: 0; }
</style>
