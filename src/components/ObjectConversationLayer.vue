<script setup lang="ts">
import { computed, defineAsyncComponent, ref, shallowRef, watch, type Component } from "vue"
import SpatialWindow from "./SpatialWindow.vue"
import { focusSpatialWindow } from "../ui/windowManager"
import type { useWorkspaceChat } from "../chat/useWorkspaceChat"
import { itemReferenceChoices, type ReferenceChoice } from "../chat/referenceChoices"
import { isItem, type Board, type FieldDefinition, type WorkspaceDocumentV2 } from "../domain/entitySchemas"
import { isItemArchived } from "../domain/archive"
import type { useObjectConversations } from "../app/useObjectConversations"
import type { useAppMesh } from "../app/useAppMesh"

const props = defineProps<{
  workspaceId: string; workspaceTitle: string; readOnly: boolean; canView: boolean
  deviceConnected: boolean; meshPresence: ReturnType<typeof useAppMesh>["meshPresence"]["value"]; networkOnline: boolean
  memberAvatars?: Record<string, string>
  document?: WorkspaceDocumentV2 | null; board?: Board | null; fields: FieldDefinition[]
  chat: ReturnType<typeof useWorkspaceChat>; conversations: ReturnType<typeof useObjectConversations>
}>()
const emit = defineEmits<{ workspaces: []; chatClose: []; sourceDismiss: [] }>()
const connected = computed(() => props.meshPresence === "connected")
const connectionLabel = computed(() => {
  if (!props.networkOnline) return "Offline · saved locally"
  if (props.deviceConnected) return "Connected"
  if (connected.value) return "Connected via Rusty"
  return props.meshPresence === "reconnecting" ? "Checking sync · saved locally" : "Saved locally"
})
const entities = computed(() => Object.values(props.document?.entities ?? {}))
const documents = computed(() => entities.value.flatMap(entity => entity.kind === "document" && !entity.archivedAt ? [entity] : []))
const fieldTitles = computed(() => Object.fromEntries<string>([
  ["title", "Title"], ["narrative", "Description"], ["overview", "Overview"],
  ["fields", "Details"], ["files", "Files"], ["subitems", "Subitems"], ["correspondence", "Correspondence"],
  ...documents.value.map(document => [`document:${document.id}`, document.title] as const),
  ...props.fields.map(field => [field.id, field.title] as const),
]))
const referenceChoices = computed(() => {
  const items = entities.value.filter(isItem).filter(item => !isItemArchived(item))
  const workspaceScope = props.conversations.scope.value, boardId = props.board?.id ?? ""
  const choices = itemReferenceChoices(items, props.fields, workspaceScope, boardId, props.board?.cardPresentation?.narrativeFieldId)
  const byId = new Map(items.map(item => [item.id, item]))
  for (const document of documents.value) {
    const item = byId.get(document.placement.parentId ?? "")
    if (item) choices.push({ title: `${item.title} · ${document.title}`, type: "Document", searchText: document.content ?? "",
      anchor: { workspaceScope, boardId, itemId: item.id, fieldId: `document:${document.id}` } } satisfies ReferenceChoice)
  }
  return choices
})
const DiscussionChat = defineAsyncComponent<Component>(() => import("./WorkspaceChat.vue"))
const applications = ref<string[]>([])
const applicationId = (url: string) => `application:${url}`

function openApplication(url: string) {
  if (applications.value.includes(url)) focusSpatialWindow(props.workspaceId, applicationId(url))
  else applications.value.push(url)
}

function closeApplication(url: string) {
  applications.value = applications.value.filter(value => value !== url)
}

watch(() => [props.workspaceId, props.canView] as const, () => { applications.value = [] })
const primaryChatComponent = shallowRef<Component | null>(null)
const primaryChatState = ref<"closed" | "loading" | "error" | "ready">("closed")
let chatLoadGeneration = 0

async function loadPrimaryChat() {
  const generation = ++chatLoadGeneration
  primaryChatState.value = "loading"
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  if (!props.chat.open.value || generation !== chatLoadGeneration) return
  try {
    const module = await import("./WorkspaceChat.vue") as { default: Component }
    if (props.chat.open.value && generation === chatLoadGeneration) {
      primaryChatComponent.value = module.default
      primaryChatState.value = "ready"
    }
  } catch {
    if (props.chat.open.value && generation === chatLoadGeneration) primaryChatState.value = "error"
  }
}

function reloadApp() { window.location.reload() }
function closeChat() { props.conversations.dismissLink("chat"); emit("chatClose") }

watch(() => props.chat.open.value, open => {
  if (open && primaryChatComponent.value) primaryChatState.value = "ready"
  else if (open) void loadPrimaryChat()
  else if (!open) { chatLoadGeneration++; primaryChatState.value = "closed" }
}, { immediate: true })
</script>

<template>
    <div v-if="chat.open.value && primaryChatState === 'loading'" class="chat-open-pending" role="status" aria-live="polite">
      <span>Opening chat…</span><button class="button button-small" type="button" @click="closeChat">Close</button>
    </div>
    <div v-else-if="chat.open.value && primaryChatState === 'error'" class="chat-open-pending" role="alert">
      <span>Chat could not load.</span><button class="button button-small" type="button" @click="reloadApp">Reload tincanban</button>
      <button class="button button-small" type="button" @click="closeChat">Close</button>
    </div>
    <component :is="primaryChatComponent" v-if="chat.open.value && primaryChatComponent && primaryChatState === 'ready'" :key="workspaceId" :workspace-title="workspaceTitle"
      :read-only="readOnly" :workspace-id="workspaceId" :workspace-scope="conversations.scope.value" :field-titles="fieldTitles"
      :members="chat.members.value" :member-avatars="memberAvatars" :reference-choices="referenceChoices" :send-message="chat.send" :target-id="conversations.linkedMessageId.value" :navigation-state="conversations.navigationState.value"
      :messages="canView ? chat.messages.value : []" :current-person-id="chat.personId.value" :sending="chat.sending.value"
      :error="chat.error.value" :loading="chat.loading.value" :connected="connected" :connection-label="connectionLabel"
      :typing-people="chat.typingPeople.value"
      @close="closeChat" @application="openApplication" @send="chat.send" @typing="chat.setTyping" @reference="conversations.openReference" @read="chat.markVisible" @thread="conversations.openThread" />
    <DiscussionChat v-for="view in conversations.currentDiscussions.value" :key="`${view.workspaceId}:${view.id}`" :workspace-id="view.workspaceId" :window-id="view.id" :title="view.title"
      :workspace-title="workspaceTitle" :workspace-scope="conversations.scope.value" :initial-context="view.context" :reference-choices="referenceChoices" :field-titles="fieldTitles" :members="chat.members.value" :member-avatars="memberAvatars"
      :messages="canView ? conversations.messages(view) : []" :all-messages="canView ? chat.messages.value : []" :current-person-id="chat.personId.value" :sending="chat.sending.value" :error="chat.error.value" :loading="chat.loading.value"
      :connected="connected" :connection-label="connectionLabel" :typing-people="chat.typingPeople.value" :read-only="readOnly" :send-message="chat.send" :target-id="view.targetId"
      @close="conversations.close(view)" @application="openApplication" @reference="conversations.openReference" @read="chat.markVisible" @typing="chat.setTyping" @thread="conversations.openThread" />
    <SpatialWindow v-for="url in applications" :key="url" :window-id="applicationId(url)" :workspace-id="workspaceId" title="Application"
      aria-label="Application" resize-label="Resize application" :initial-width="820" :initial-height="760" @close="closeApplication(url)">
      <iframe class="application-frame" :src="url" title="Job application" referrerpolicy="origin"
        sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads" />
    </SpatialWindow>
    <button v-if="conversations.selection.value && !readOnly" class="button button-small selection-discuss" type="button" aria-label="Discuss selection"
      :style="{ left: `${conversations.selection.value.x}px`, top: `${conversations.selection.value.y}px` }" @pointerdown.prevent @click="conversations.selectedDiscuss">{{ conversations.openChats.value.length ? "Discuss in…" : "Discuss" }}</button>
    <div v-if="conversations.contextMenu.value && !readOnly" class="discussion-context-menu" role="menu" :aria-label="conversations.contextMenu.value.chooseChat ? 'Choose chat' : 'Discussion actions'"
      :style="{ left: `${conversations.contextMenu.value.x}px`, top: `${conversations.contextMenu.value.y}px` }" @pointerdown.prevent>
      <template v-if="conversations.contextMenu.value.chooseChat">
        <p class="discussion-picker-status" role="status">{{ chat.sending.value ? "Wait for the message to finish saving, then choose a chat." : "Choose where to add this reference." }}</p>
        <button v-for="chatWindow in conversations.openChats.value" :key="chatWindow.id" :disabled="chat.sending.value" class="button button-small" role="menuitem" type="button" @click="conversations.discussIn(chatWindow.id)">Discuss in #{{ chatWindow.title }}</button>
        <button class="button button-small" role="menuitem" type="button" @click="conversations.discussIn()">New discussion</button>
      </template>
      <button v-else class="button button-small" role="menuitem" type="button" @click="conversations.contextualDiscuss">Discuss</button>
    </div>
    <aside v-if="conversations.sourceState.value" class="source-feedback" role="status">{{ conversations.sourceState.value }}<button type="button" aria-label="Dismiss source feedback" @click="emit('sourceDismiss')">×</button></aside>
    <aside v-if="conversations.navigationState.value" class="source-feedback" role="status">{{ conversations.navigationState.value }}
      <button class="button button-small" type="button" @click="emit('workspaces')">Open workspaces</button>
      <button class="button button-small" type="button" @click="conversations.navigate">Retry message link</button>
    </aside>
</template>

<style scoped>
.application-frame { display: block; width: 100%; height: 100%; min-height: 0; border: 0; }
.selection-discuss { position: fixed; z-index: 28; touch-action: manipulation; }
.discussion-context-menu { position: fixed; z-index: 28; padding: var(--space-1); background: var(--panel); border: 2px solid var(--ink); box-shadow: 3px 3px 0 var(--ink); display: grid; gap: var(--space-1); max-width: min(22rem, calc(100vw - 16px)); max-height: calc(100dvh - 16px); overflow-y: auto; }
.discussion-picker-status { min-height: 3em; margin: 0; font-size: var(--site-font-secondary-size, 14px); }
.discussion-context-menu button { width: 100%; white-space: normal; overflow-wrap: anywhere; text-align: left; }
.source-feedback { position: fixed; bottom: 12px; left: 12px; z-index: 29; max-width: calc(100vw - 24px); padding: var(--space-2) var(--space-3); background: var(--panel); border: 2px solid var(--ink); overflow-wrap: anywhere; }
.chat-open-pending { position: fixed; z-index: 10001; inset: 50% auto auto 50%; display: flex; align-items: center; gap: var(--space-3); max-width: calc(100vw - 24px); padding: var(--space-3); transform: translate(-50%, -50%); background: var(--panel); color: var(--ink); border: 2px solid var(--line); box-shadow: 6px 6px 0 var(--ink); }
</style>
