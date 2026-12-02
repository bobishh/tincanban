<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, shallowRef, type Component } from "vue"
import SpatialWindow from "./SpatialWindow.vue"
import type { ReferenceChoice } from "../chat/referenceChoices"
import ParticipantAvatar from "./ParticipantAvatar.vue"
import MessageLinkAction from "./MessageLinkAction.vue"
import { chatDraft } from "../ui/chatDrafts"
import { conversationRoots, MAX_REFERENCES, MAX_MENTIONS, type Anchor, type MessageContext } from "../chat/context"

const messageMarkdown = shallowRef<Component>()
void (import("./MarkdownContent.vue") as Promise<{ default: Component }>).then(
  module => { messageMarkdown.value = module.default },
  () => {
    // Saved messages remain readable while the formatter is unavailable.
  },
)

interface ChatMessage {
  id: string
  personId: string
  name: string
  body: string
  createdAt: string
  context?: MessageContext
  status?: "saving"
  automated?: boolean
}

const props = withDefaults(
  defineProps<{
  readOnly?: boolean
    workspaceId?: string
    workspaceScope?: string
    windowId?: string
    title?: string
    connectionLabel?: string
    initialContext?: MessageContext
    fieldTitles?: Record<string, string>
    referenceChoices?: readonly ReferenceChoice[]
  members?: readonly {personId: string; name: string}[]
  memberAvatars?: Record<string, string>
    allMessages?: readonly ChatMessage[]
    targetId?: string
    navigationState?: string
    sendMessage?: (body: string, context?: MessageContext) => Promise<boolean>
    workspaceTitle: string
    messages: readonly ChatMessage[]
    currentPersonId: string
    sending: boolean
    error: string
    loading: boolean
    connected: boolean
    typingPeople: readonly string[]
  }>(),
  {
    workspaceTitle: "",
    messages: () => [],
    currentPersonId: "",
    sending: false,
    error: "",
    loading: false,
    connected: false,
    typingPeople: () => [],
  }
)

const emit = defineEmits<{
  close: []
  send: [body: string]
  typing: [active: boolean]
  reference: [anchor: Anchor]
  read: [ids: string[]]
  thread: [messageId: string, replying?: boolean]
}>()

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }
const cached = chatDraft(props.workspaceId ?? "", props.windowId ?? "chat", props.initialContext)
const draft = computed({ get: () => cached.body, set: value => { cached.body = value } })
const context = computed({ get: () => cached.context, set: value => { cached.context = value } })
function attachInitialContext(value?: MessageContext) {
  if (!value) return
  if (value.replyTo && (value.replyTo !== context.value.replyTo || value.conversationRootId !== context.value.conversationRootId)) context.value = clone(value)
  else if (!value.replyTo && !draft.value && !context.value.replyTo) context.value.references = clone(value.references)
  else for (const anchor of value.references) {
    if (context.value.references.length < MAX_REFERENCES && !context.value.references.some(existing => JSON.stringify(existing) === JSON.stringify(anchor))) context.value.references.push(clone(anchor))
  }
}
attachInitialContext(props.initialContext)
const composerInput = ref<HTMLTextAreaElement | null>(null)
const mentionRange = ref<{ start: number; end: number; query: string } | null>(null)
const mentionIndex = ref(0)
const mentionChoices = computed(() => (props.members ?? []).filter(member =>
  member.name.toLocaleLowerCase().includes((mentionRange.value?.query ?? "").toLocaleLowerCase())))
const mentionListId = computed(() => `mentions-${props.windowId ?? 'chat'}`)
function updateMention() {
  const input = composerInput.value
  if (!input || isComposing.value || input.selectionStart !== input.selectionEnd) { mentionRange.value = null; return }
  const end = input.selectionStart
  const match = /(?:^|[\s(])@([^\s@,;!?()]*)$/u.exec(input.value.slice(0, end))
  mentionRange.value = match && match.index + match[0].length === end ? { start: end - match[1]!.length - 1, end, query: match[1]! } : null
  mentionIndex.value = 0
}
function composerKeyUp(event: KeyboardEvent) {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) updateMention()
}
async function mention(member: { personId: string; name: string }) {
  const range = mentionRange.value
  if (!range || context.value.mentions.length >= MAX_MENTIONS && !context.value.mentions.includes(member.personId)) return
  if (!context.value.mentions.includes(member.personId)) context.value.mentions.push(member.personId)
  const suffix = draft.value.slice(range.end)
  const replacement = `@${member.name}${/^[\s,.!?;:]/u.test(suffix) ? "" : " "}`
  draft.value = draft.value.slice(0, range.start) + replacement + suffix
  mentionRange.value = null
  await nextTick()
  const caret = range.start + replacement.length + (suffix.startsWith(" ") ? 1 : 0)
  composerInput.value?.focus({ preventScroll: true })
  composerInput.value?.setSelectionRange(caret, caret)
}
function mentionKey(event: KeyboardEvent): boolean {
  if (!mentionRange.value) return false
  if (event.key === "Escape") { mentionRange.value = null; event.preventDefault(); event.stopPropagation(); return true }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault()
    const count = mentionChoices.value.length
    if (count) mentionIndex.value = (mentionIndex.value + (event.key === "ArrowDown" ? 1 : count - 1) + count) % count
    return true
  }
  if (event.key !== "Enter" || event.shiftKey) return false
  event.preventDefault()
  const selected = mentionChoices.value[Math.max(0, mentionIndex.value)]
  if (selected) void mention(selected)
  return true
}
function resetComposerContext() {
  const initial = props.initialContext
  context.value = { references: clone(initial?.references ?? []), mentions: [],
    ...(props.windowId?.startsWith("conversation:") && initial?.conversationRootId
      ? { replyTo: initial.conversationRootId, conversationRootId: initial.conversationRootId } : {}) }
}
const replyQuote = computed(() => props.messages.find(message => message.id === context.value.replyTo)?.body ?? "Message unavailable")
function quote(message: ChatMessage) { return (props.allMessages ?? props.messages).find(candidate => candidate.id === message.context?.replyTo)?.body ?? "Message unavailable" }
const threadRoots = computed(() => {
  const all = (props.allMessages ?? props.messages).map(message => ({ id: message.id, workspaceId: props.workspaceScope ?? "", context: message.context }))
  return new Map([...conversationRoots(all)].flatMap(([id, root]) => {
    return root.state === "invalid" ? [] : [[id, root.rootId] as const]
  }))
})
const inThread = computed(() => Boolean(props.windowId?.startsWith("conversation:")))
const threadRoot = computed(() => (props.allMessages ?? props.messages).find(message => message.id === props.initialContext?.conversationRootId))
function visibleReferences(message: ChatMessage) {
  const inherited = inThread.value && message.context?.replyTo ? threadRoot.value?.context?.references ?? [] : []
  return (message.context?.references ?? []).filter(anchor => !inherited.some(parent => JSON.stringify(parent) === JSON.stringify(anchor)))
}
const replyCounts = computed(() => {
  const counts = new Map<string, number>()
  for (const message of props.allMessages ?? props.messages) {
    const root = message.context?.replyTo ? threadRoots.value.get(message.id) : undefined
    if (root && !message.status) counts.set(root, (counts.get(root) ?? 0) + 1)
  }
  return counts
})
function anchorLabel(anchor: Anchor) {
  const item = props.referenceChoices?.find(choice => choice.anchor.itemId === anchor.itemId)?.title ?? "Open item"
  return anchor.selection?.exact ?? (anchor.fieldId ? `${item} · ${props.fieldTitles?.[anchor.fieldId] ?? "Field"}` : item)
}
watch(() => props.initialContext, attachInitialContext)
const isSubmitting = ref(false)
const isComposing = ref(false)
const userJustSent = ref(false)
const submittedDraft = ref("")
const messageListRef = ref<HTMLElement | null>(null)
const isAtBottom = ref(true)
const visibleCount = ref(100)
const availableMessages = computed<readonly ChatMessage[]>(() => {
  if (!props.messages) return []
  if (props.messages.length > 2000) {
    return props.messages.slice(-2000)
  }
  return props.messages
})

const hasEarlier = computed(() => {
  return availableMessages.value.length > visibleCount.value
})

const displayedMessages = computed(() => {
  const all = availableMessages.value
  const visible = all.length <= visibleCount.value ? all : all.slice(-visibleCount.value)
  if (inThread.value) return visible
  const roots = new Set(visible.filter(message => !message.context?.replyTo).map(message => message.id))
  return visible.filter(message => !message.context?.replyTo || !roots.has(threadRoots.value.get(message.id) ?? ""))
})
const reviewUrl = ref<string>()
const closeReview = ref<HTMLButtonElement>()
let reviewTrigger: HTMLButtonElement | undefined
const applicationReviews = computed(() => {
  const urls = new Map<string, string>()
  for (const message of displayedMessages.value) {
    if (!message.automated) continue
    const link = message.body.split("\n").find(line =>
      /^https:\/\/reflux\.meta-uber-engineer\.dev\/workflows\/[a-zA-Z0-9_-]+\/signals\/[1-9][0-9]*\/job-application$/.test(line))
    if (link) urls.set(message.id, link)
  }
  return urls
})

async function openApplicationReview(id: string, event: MouseEvent) {
  reviewUrl.value = applicationReviews.value.get(id)
  if (event.currentTarget instanceof HTMLButtonElement) reviewTrigger = event.currentTarget
  await nextTick()
  closeReview.value?.focus()
}

async function hideApplicationReview() {
  reviewUrl.value = undefined
  await nextTick()
  reviewTrigger?.focus()
  reviewTrigger = undefined
}

watch(() => props.workspaceId, () => { reviewUrl.value = undefined; reviewTrigger = undefined })
const typingLabel = computed(() => props.typingPeople.length === 1
  ? `${props.typingPeople[0]} is typing…`
  : props.typingPeople.length > 1 ? `${props.typingPeople[0]} and ${props.typingPeople.length - 1} others are typing…` : "")

function isScrolledToBottom(el: HTMLElement, threshold = 40): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold
}

function handleScroll() {
  const el = messageListRef.value
  if (!el) return
  isAtBottom.value = isScrolledToBottom(el)
  reportVisible()
}

function reportVisible() {
  const log = messageListRef.value
  const window = log?.closest<HTMLElement>(".spatial-window")
  if (!log || !window?.contains(document.activeElement) || props.loading) return
  const bounds = log.getBoundingClientRect()
  const ids = [...log.querySelectorAll<HTMLElement>("[data-message-id]")].filter(element => {
    const rect = element.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom
  }).map(element => element.dataset.messageId!)
  emit("read", ids)
}

async function scrollToBottom(smooth = false) {
  await nextTick()
  const el = messageListRef.value
  if (!el) return
  el.scrollTo({
    top: el.scrollHeight,
    behavior: smooth ? "smooth" : "auto",
  })
}

async function loadEarlier() {
  const el = messageListRef.value
  if (!el) return
  const prevHeight = el.scrollHeight
  const prevTop = el.scrollTop

  visibleCount.value = Math.min(
    visibleCount.value + 100,
    2000,
    availableMessages.value.length
  )

  await nextTick()
  const newHeight = el.scrollHeight
  el.scrollTop = prevTop + (newHeight - prevHeight)
}

async function handleSubmit() {
  const text = draft.value.trim()
  if (!text || props.sending || isSubmitting.value) {
    return
  }
  isSubmitting.value = true
  userJustSent.value = true
  submittedDraft.value = text
  draft.value = ""
  emit("typing", false)
  if (props.sendMessage) {
    const sentContext = clone(context.value)
    const success = await props.sendMessage(text, sentContext.references.length || sentContext.mentions.length || sentContext.replyTo ? sentContext : undefined)
    if (success) {
      resetComposerContext()
      cached.context = clone(context.value)
    } else if (!draft.value) { draft.value = text; context.value = sentContext }
    isSubmitting.value = false
  } else emit("send", text)
  void scrollToBottom(true)
  await nextTick()
  document.getElementById(`message-${props.windowId ?? 'chat'}`)?.focus({ preventScroll: true })
}

function closeChat() {
  emit("typing", false)
  emit("close")
}

watch(draft, value => emit("typing", Boolean(value.trim())))
let revealedTarget = ""
async function revealTarget() {
  if (!props.targetId) { revealedTarget = ""; return }
  if (revealedTarget === props.targetId) return
  visibleCount.value = 2000
  await nextTick()
  if (revealedTarget === props.targetId) return
  const element = messageListRef.value?.querySelector(`[data-message-id="${CSS.escape(props.targetId)}"]`) as HTMLElement | null
  if (element) revealedTarget = props.targetId
  element?.scrollIntoView({ block: "center" })
  element?.focus({ preventScroll: true })
  reportVisible()
}
watch(() => [props.targetId, props.messages.length, props.loading], () => { void revealTarget() }, { immediate: true })

function handleKeyDown(e: KeyboardEvent) {
  if (!e.isComposing && !isComposing.value && mentionKey(e)) return
  if (e.key === "Enter") {
    if (e.shiftKey || e.isComposing || isComposing.value) {
      return
    }
    e.preventDefault()
    void handleSubmit()
  }
}

watch(
  [() => props.sending, () => props.error] as const,
  ([sending, error], [prevSending]) => {
    if (prevSending && !sending) {
      isSubmitting.value = false
      if (error && !draft.value) draft.value = submittedDraft.value
      submittedDraft.value = ""
    } else if (sending) {
      isSubmitting.value = true
    }
    if (error) {
      isSubmitting.value = false
    }
  }
)

watch(
  () => props.messages,
  async (newMsgs) => {
    const el = messageListRef.value
    if (!el) return

    const lastMsg = newMsgs && newMsgs.length > 0 ? newMsgs[newMsgs.length - 1] : null
    const isFromMe = Boolean(
      lastMsg &&
      props.currentPersonId &&
      lastMsg.personId === props.currentPersonId
    )

    const shouldScroll = !props.targetId && (userJustSent.value || isFromMe || isAtBottom.value)
    if (shouldScroll) {
      userJustSent.value = false
      await nextTick()
      await scrollToBottom(true)
    }
    if (!props.targetId) reportVisible()
  },
  { deep: true }
)

watch(
  () => props.loading,
  async (newLoading, oldLoading) => {
    if (oldLoading && !newLoading) {
      await nextTick()
      await scrollToBottom(false)
    }
  }
)

onMounted(async () => {
  await nextTick()
  if (props.targetId) await revealTarget()
  else await scrollToBottom(false)
  reportVisible()
  if (!props.readOnly) document.getElementById(`message-${props.windowId ?? 'chat'}`)?.focus({ preventScroll: true })
})

function formatDisplayTime(createdAt: string): string {
  if (!createdAt) return ""
  try {
    const d = new Date(createdAt)
    if (isNaN(d.getTime())) return createdAt
    const date = d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    return `${date} · ${time}`
  } catch {
    return createdAt
  }
}
</script>

<template>
  <SpatialWindow :window-id="windowId ?? 'chat'" :workspace-id="workspaceId ?? ''" :title="title ?? (`Chat${workspaceTitle ? ` · ${workspaceTitle}` : ''}`)" resize-label="Resize chat" :aria-label="title ?? 'Workspace chat'" close-label="Close" :initial-width="680" :initial-height="720" @close="closeChat">
    <template #header><div class="chat-window-heading"><strong>{{ title ?? (`Chat${workspaceTitle ? ` · ${workspaceTitle}` : ''}`) }}</strong><span v-if="connectionLabel || connected" class="chat-connection" :class="{ 'is-connected': connected }">{{ connectionLabel ?? 'Connected' }}</span></div></template>
    <section v-if="reviewUrl" class="chat-dialog conversation-content chat-application-review" aria-label="Application review">
      <div class="application-review-actions">
        <button ref="closeReview" class="button button-small" type="button" @click="hideApplicationReview">Close application review</button>
        <a :href="reviewUrl" target="_blank" rel="noopener noreferrer">Sign in or open in Acidreflux</a>
      </div>
      <iframe :src="reviewUrl" title="Job application review" referrerpolicy="origin"
        sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads" />
    </section>
    <div v-show="!reviewUrl" class="chat-dialog conversation-content">
      <p v-if="navigationState" role="status">{{ navigationState }}</p>
      <div ref="messageListRef" class="chat-messages-log" role="log" aria-label="Messages" @scroll="handleScroll">
        <button v-if="hasEarlier" class="button button-small" type="button" @click="loadEarlier">Load earlier messages</button>
        <p v-if="loading" role="status">Loading messages…</p>
        <p v-else-if="!displayedMessages.length">No messages yet. Send a message to start chatting.</p>
        <article v-for="msg in displayedMessages" :key="msg.id" v-memo="[msg.personId, msg.body, msg.name, msg.createdAt, msg.status, msg.context, memberAvatars?.[msg.personId], replyCounts.get(msg.id), targetId, readOnly, workspaceScope, referenceChoices, fieldTitles, inThread, threadRoot, currentPersonId, applicationReviews.get(msg.id)]" class="chat-message-item" :data-message-id="msg.id" tabindex="-1" :class="{ 'is-own': Boolean(currentPersonId) && msg.personId === currentPersonId, 'is-reply': Boolean(msg.context?.replyTo), 'is-linked-message': msg.id === targetId }">
          <div class="chat-message-meta">
            <ParticipantAvatar :person-id="msg.personId" :avatar-data="memberAvatars?.[msg.personId]" />
            <strong class="chat-message-author">{{ msg.name || 'Anonymous' }}</strong>
            <span v-if="currentPersonId && msg.personId === currentPersonId" class="chat-author-tag">(You)</span>
            <time class="chat-message-time" :datetime="msg.createdAt">{{ formatDisplayTime(msg.createdAt) }}</time>
            <span v-if="msg.status === 'saving'" class="chat-message-pending">Saving locally…</span>
          </div>
          <blockquote v-if="!inThread && msg.context?.replyTo" class="reply-quote">{{ quote(msg) }}</blockquote>
          <div v-if="visibleReferences(msg).length" class="reference-chips">
            <button v-for="(anchor, index) in visibleReferences(msg)" :key="index" class="button button-small" type="button" @click="emit('reference', anchor)">{{ anchorLabel(anchor) }}</button>
          </div>
          <component :is="messageMarkdown" v-if="messageMarkdown" class="chat-message-body reading-prose" :source="msg.body" />
          <div v-else class="chat-message-body reading-prose">{{ msg.body }}</div>
          <div class="message-actions">
            <button v-if="!readOnly && applicationReviews.has(msg.id)" class="button button-small" type="button" @click="openApplicationReview(msg.id, $event)">Review application</button>
            <button v-if="!inThread && !readOnly && !msg.status && !msg.context?.replyTo && !replyCounts.get(msg.id)" class="message-action" type="button" aria-label="Reply to message" @click="emit('thread', msg.id, true)">Reply</button>
            <button v-if="!inThread && !msg.context?.replyTo && replyCounts.get(msg.id) && !msg.status" class="message-action" type="button" @click="emit('thread', msg.id)">{{ replyCounts.get(msg.id) }} {{ replyCounts.get(msg.id) === 1 ? 'reply' : 'replies' }}</button>
            <button v-if="!inThread && msg.context?.replyTo && !msg.status" class="message-action" type="button" @click="emit('thread', msg.id)">View conversation</button>
            <MessageLinkAction v-if="workspaceScope" :workspace-scope="workspaceScope" :message-id="msg.id" :disabled="Boolean(msg.status)" />
          </div>
        </article>
        <div v-if="typingLabel" class="chat-typing" role="status" aria-label="Typing presence">{{ typingLabel }}</div>
      </div>
      <p v-if="error" class="form-error chat-error-banner reading-explanation" role="alert">{{ error }}</p>
      <p v-if="readOnly" class="chat-status">Visitor · view only</p>
      <footer v-else class="chat-footer">
        <div class="reference-chips">
          <span v-for="(anchor, index) in context.references" :key="index" class="draft-reference"><button class="button button-small" type="button" @click="emit('reference', anchor)">{{ anchorLabel(anchor) }}</button><button class="button button-small" type="button" aria-label="Remove reference" @click="context.references.splice(index, 1)">×</button></span>
        </div>
        <div v-if="context.replyTo && !inThread" class="reply-quote">Replying to: {{ replyQuote }} <button type="button" aria-label="Cancel reply" @click="context.replyTo = undefined; context.conversationRootId = undefined">×</button></div>
        <div v-if="context.mentions.length" class="reference-chips"><span v-for="personId in context.mentions" :key="personId">@{{ members?.find(member => member.personId === personId)?.name ?? 'Participant' }} <button class="button button-small" type="button" aria-label="Remove mention" @click="context.mentions = context.mentions.filter(id => id !== personId)">×</button></span></div>
        <form class="chat-composer-form" @submit.prevent="handleSubmit">
          <div v-if="mentionRange" :id="mentionListId" class="mention-popup" role="listbox" aria-label="Participants" @pointerdown.prevent>
            <p v-if="!mentionChoices.length" role="status" aria-label="Participant search">No participants found</p>
            <button v-for="(member, index) in mentionChoices" :id="`${mentionListId}-${index}`" :key="member.personId" class="mention-option" type="button" role="option"
              :aria-selected="index === Math.max(0, mentionIndex)" :disabled="context.mentions.length >= MAX_MENTIONS && !context.mentions.includes(member.personId)" @click="mention(member)">
              <ParticipantAvatar :person-id="member.personId" :avatar-data="memberAvatars?.[member.personId]" /><span>{{ member.name }}</span>
            </button>
          </div>
          <label :for="`message-${windowId ?? 'chat'}`" class="chat-composer-label">Message</label>
          <textarea ref="composerInput" :id="`message-${windowId ?? 'chat'}`" v-model="draft" class="chat-textarea reading-input" aria-label="Message" placeholder="Message…" :disabled="isSubmitting" rows="3" aria-autocomplete="list" aria-haspopup="listbox" :aria-expanded="Boolean(mentionRange)" :aria-controls="mentionRange ? mentionListId : undefined" :aria-activedescendant="mentionRange && mentionChoices.length ? `${mentionListId}-${Math.max(0, mentionIndex)}` : undefined" @input="updateMention" @click="updateMention" @keyup="composerKeyUp" @blur="mentionRange = null" @keydown="handleKeyDown" @compositionstart="isComposing = true; mentionRange = null" @compositionend="isComposing = false; updateMention()" />
          <button class="button button-primary chat-submit-btn" type="submit" aria-label="Send message" :disabled="!draft.trim() || sending || isSubmitting">{{ sending ? 'Saving…' : 'Send' }}</button>
        </form>
      </footer>
    </div>
  </SpatialWindow>
</template>

<style src="./WorkspaceChat.css" scoped></style>
<style src="../styles/design-system/reading-fonts.css"></style>
<style scoped>
.conversation-content { width: 100%; height: 100%; min-width: 0; min-height: 0; max-width: none; max-height: none; border: 0; box-shadow: none; padding: var(--space-3) var(--space-4); }
.chat-application-review { display: grid; grid-template-rows: auto minmax(0, 1fr); gap: var(--space-2); }
.application-review-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.chat-application-review iframe { width: 100%; height: 100%; border: 0; }
.chat-message-meta { align-items: center; }
.reference-chips, .message-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); margin-block: var(--space-1); }
.draft-reference { display: inline-flex; align-items: center; }
.reference-chips button { white-space: normal; overflow-wrap: anywhere; text-align: left; }
.reply-quote { margin: var(--space-1) 0; padding: var(--space-1) var(--space-2); border-left: 2px solid var(--muted); color: var(--muted); overflow-wrap: anywhere; }
.mention-popup { position: absolute; z-index: 4; inset-inline-start: 0; bottom: calc(100% + var(--space-1)); min-width: min(16rem, 100%); max-width: 100%; max-height: min(18rem, 40dvh); overflow-y: auto; padding: var(--space-1); border: 2px solid var(--line); background: var(--panel); box-shadow: 3px 3px 0 var(--line); }
.mention-popup p { margin: var(--space-2); }
.mention-option { display: flex; align-items: center; gap: var(--space-2); width: 100%; padding: var(--space-2); border: 0; text-align: left; color: var(--ink); }
.mention-option[aria-selected="true"] { background: var(--soft); }
.chat-composer-form { position: relative; display: grid; gap: var(--space-1); }
.chat-window-heading { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); }
.chat-window-heading .chat-connection { margin: 0; font-size: .65rem; letter-spacing: 0; }
@media (max-width: 600px) {
  .conversation-content { padding: var(--space-1) var(--space-2); }
  .chat-footer { position: relative; margin-top: var(--space-1); padding-top: var(--space-1); }
  .chat-footer > .reference-chips:empty { display: none; }
  .chat-composer-form { grid-template-columns: minmax(0, 1fr) auto; align-items: end; }
  .chat-composer-label { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); }
  .chat-textarea { grid-column: 1; height: 48px; min-height: var(--control-size); max-height: 88px; resize: none; padding: var(--space-2); }
  .chat-submit-btn { grid-column: 2; width: auto; min-height: var(--control-size); padding: var(--space-1) var(--space-2); }
  .chat-messages-log { gap: var(--space-2); padding: var(--space-2); }
  .chat-message-item { padding: var(--space-2) var(--space-2); gap: var(--space-1); }
  .chat-author-tag { display: none; }
  .chat-message-meta { gap: var(--space-1); }
  .chat-message-time { font-size: .65rem; }
}
</style>
