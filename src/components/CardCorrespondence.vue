<script setup lang="ts">
import { computed } from "vue"
import { MarkdownContent } from "../ui/markdownContent"
import type { CardEmail, CardTextSource } from "../domain/cardCorrespondence"
import type { ApplicationSourceData } from "../domain/applicationSourceData"

const props = defineProps<{ messages: CardEmail[]; deliveries: number; original: CardTextSource[]; sources: ApplicationSourceData[]; compact: boolean; canDiscuss: boolean }>()
const emit = defineEmits<{ discuss: [id: string] }>()
const recent = computed(() => [...props.messages].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)))
</script>

<template>
  <component :is="compact ? 'section' : 'details'" class="paper-correspondence">
    <summary v-if="!compact">Correspondence <span v-if="messages.length">· {{ messages.length }}</span></summary>
    <div class="paper-correspondence-body" data-discussion-field="correspondence" data-discussion-text tabindex="-1">
      <details v-for="message in recent" :key="message.id" class="paper-letter">
        <summary>{{ message.title }} <span>{{ message.date }}</span></summary>
        <div :data-discussion-field="message.id" data-discussion-text tabindex="-1">
          <p v-if="message.from" class="paper-letter-from">{{ message.from }}</p>
          <pre>{{ message.text }}</pre>
        </div>
        <button v-if="canDiscuss" class="paper-text-button" type="button" :aria-label="`Discuss ${message.title}`" @click="emit('discuss', message.id)">Discuss</button>
      </details>
      <details v-if="sources.length || deliveries" class="paper-letter">
        <summary>Intake details</summary>
        <p v-if="deliveries">{{ deliveries }} recorded deliveries</p>
        <ul v-if="sources.length">
          <li v-for="source in sources" :key="source.recordId">{{ source.observation.origin }} · {{ source.observation.status }} · {{ source.observation.observedAt }}</li>
        </ul>
      </details>
      <details v-for="source in original" :key="source.anchor" class="paper-letter">
        <summary>Original {{ source.title }}</summary>
        <MarkdownContent class="reading-prose" :data-discussion-field="source.anchor" data-discussion-text :source="source.text" />
      </details>
      <button v-if="!compact && canDiscuss" class="paper-text-button" type="button" @click="emit('discuss', 'correspondence')">Discuss correspondence</button>
    </div>
  </component>
</template>

<style scoped>
.paper-correspondence summary { font-family: system-ui, sans-serif; padding: var(--space-2); cursor: pointer; min-width: 0; overflow-wrap: anywhere; font-weight: 650; }
.paper-correspondence-body { min-width: 0; }
.paper-letter { border-block-start: 1px solid var(--soft); }
.paper-letter summary span, .paper-letter-from { color: var(--muted); font-size: .8em; }
.paper-letter p, .paper-letter pre { margin: var(--space-2); }
.paper-letter pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
</style>
