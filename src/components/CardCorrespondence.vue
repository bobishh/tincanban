<script setup lang="ts">
import { computed } from "vue"
import type { CardEmail } from "../domain/cardCorrespondence"
import type { ApplicationSourceData } from "../domain/applicationSourceData"

const props = defineProps<{ messages: CardEmail[]; deliveries: number; sources: ApplicationSourceData[]; compact: boolean; canDiscuss: boolean }>()
const emit = defineEmits<{ discuss: [id: string] }>()
const recent = computed(() => [...props.messages].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)))
</script>

<template>
  <section class="paper-correspondence">
    <h3 v-if="!compact">Correspondence <span v-if="messages.length">· {{ messages.length }}</span></h3>
    <div class="paper-correspondence-body" data-discussion-field="correspondence" data-discussion-text tabindex="-1">
      <section v-for="message in recent" :key="message.id" class="paper-letter">
        <h4>{{ message.title }} <span>{{ message.date }}</span></h4>
        <div :data-discussion-field="message.id" data-discussion-text tabindex="-1">
          <p v-if="message.from" class="paper-letter-from">{{ message.from }}</p>
          <pre>{{ message.text }}</pre>
        </div>
        <button v-if="canDiscuss" class="paper-text-button" type="button" :aria-label="`Discuss ${message.title}`" @click="emit('discuss', message.id)">Discuss</button>
      </section>
      <section v-if="sources.length || deliveries" class="paper-letter">
        <h4>Intake details</h4>
        <p v-if="deliveries">{{ deliveries }} recorded deliveries</p>
        <ul v-if="sources.length">
          <li v-for="source in sources" :key="source.recordId">{{ source.observation.origin }} · {{ source.observation.status }} · {{ source.observation.observedAt }}</li>
        </ul>
      </section>
      <button v-if="!compact && canDiscuss" class="paper-text-button" type="button" @click="emit('discuss', 'correspondence')">Discuss correspondence</button>
    </div>
  </section>
</template>

<style scoped>
.paper-correspondence h3 { margin: 0 0 var(--space-2); font: 650 .85rem/1.3 system-ui, sans-serif; }
.paper-correspondence-body { min-width: 0; }
.paper-letter { border-block-start: 1px solid var(--soft); }
.paper-letter h4 { margin: var(--space-2); font: 650 .72rem/1.25 system-ui, sans-serif; }
.paper-letter h4 span, .paper-letter-from { color: var(--muted); font-size: .8em; }
.paper-letter p, .paper-letter pre { margin: var(--space-2); }
.paper-letter pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
</style>
