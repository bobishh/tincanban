<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue"
import { canvasAppearances, paperFolds, type CardCanvas as Layout, type CanvasPosition } from "../domain/cardCanvas"
import { groupCardBlocks, type CardContentBlock } from "../ui/cardCanvasBlocks"
import CardCanvas from "./CardCanvas.vue"

const props = defineProps<{
  blocks: CardContentBlock[]
  layout?: Layout
  focusNotes?: boolean
  defaultPreview: string[]
  previewFields: Array<{ id: string; title: string }>
  save?: (value: Layout, expected: Layout | null) => Promise<void>
  canDiscuss?: boolean
}>()
const emit = defineEmits<{ discuss: [block: CardContentBlock] }>()
defineSlots<{ default(props: { block: CardContentBlock; compact: boolean }): unknown; actions(): unknown }>()

const root = useTemplateRef<HTMLElement>("root")
const view = ref<"list" | "canvas">(
  !props.focusNotes && props.layout && typeof window !== "undefined" && window.matchMedia("(min-width: 641px) and (pointer: fine)").matches ? "canvas" : "list",
)
const draft = shallowRef<Layout>()
const expected = shallowRef<Layout | null>(null)
const canvas = useTemplateRef<{ positions: () => CanvasPosition[] }>("canvas")
const selected = ref<string[]>([])
const groupName = ref("")
const saving = ref(false)
const error = ref("")
const layout = computed(() => draft.value ?? props.layout)
const canvasBlocks = computed(() => props.blocks.filter(block => block.kind !== "fields" || block.count))
const nodes = computed(() => groupCardBlocks(canvasBlocks.value, layout.value?.groups ?? []))
const listNodes = computed(() => {
  const arranged = groupCardBlocks(props.blocks, props.layout?.groups ?? [])
  return arranged.filter(node => node.kind !== "file" && node.kind !== "field")
})
const ungrouped = computed(() => nodes.value.filter(node => node.kind !== "group"))
const preview = computed(() => layout.value?.preview ?? props.defaultPreview)
const previewOptions = computed(() => [
  ...props.blocks.filter(block => ["description", "files", "subitems"].includes(block.kind)),
  ...props.previewFields,
])
const appearanceOptions = computed(() => nodes.value.flatMap(node => node.kind === "group" ? [node, ...node.blocks] : [node]))

async function revealNotes() {
  view.value = "list"
  await nextTick()
  const note = root.value?.querySelector<HTMLElement>("[data-paper-color] summary")
  note?.focus({ preventScroll: true })
  note?.scrollIntoView({ block: "center" })
}
onMounted(() => { if (props.focusNotes) void revealNotes() })
watch(() => props.focusNotes, visible => { if (visible) void revealNotes() })

function begin() {
  if (!props.save || !canvas.value) return
  expected.value = props.layout ?? null
  const saved = props.layout
  const positions = new Map(saved?.positions.map(position => [position.id, position]))
  for (const position of canvas.value.positions()) positions.set(position.id, position)
  draft.value = { ...saved, positions: [...positions.values()], groups: saved?.groups ?? [], preview: saved?.preview ?? null }
}

function cancel() {
  draft.value = undefined
  selected.value = []
  groupName.value = ""
  error.value = ""
}

async function saveLayout() {
  if (!draft.value || !props.save || saving.value) return
  saving.value = true
  error.value = ""
  try {
    await props.save(draft.value, expected.value)
    cancel()
  } catch (caught) { error.value = caught instanceof Error ? caught.message : String(caught) }
  finally { saving.value = false }
}

function move(position: CanvasPosition) {
  if (!draft.value) return
  draft.value = { ...draft.value, positions: [...draft.value.positions.filter(entry => entry.id !== position.id), position] }
}

function group() {
  if (!draft.value) return
  const blocks = ungrouped.value.filter(node => selected.value.includes(node.id)).map(node => node.id)
  const title = groupName.value.trim()
  if (!title || blocks.length < 2) return
  const id = `group:${crypto.randomUUID()}`
  const firstPosition = draft.value.positions.find(position => position.id === blocks[0]) ?? canvas.value?.positions().find(position => position.id === blocks[0])
  draft.value = { ...draft.value, groups: [...draft.value.groups, { id, title, blocks }] }
  if (firstPosition) move({ ...firstPosition, id })
  selected.value = []
  groupName.value = ""
}

function ungroup(id: string) {
  if (!draft.value) return
  const folds = { ...draft.value.folds }
  delete folds[id]
  draft.value = {
    ...draft.value,
    positions: draft.value.positions.filter(position => position.id !== id),
    groups: draft.value.groups.filter(entry => entry.id !== id),
    folds,
  }
}

function setPreview(id: string, event: Event) {
  if (!draft.value) return
  const choices = new Set(preview.value)
  if ((event.target as HTMLInputElement).checked) choices.add(id)
  else choices.delete(id)
  draft.value = { ...draft.value, preview: [...choices] }
}

function setFigure(id: string, event: Event) {
  if (!draft.value) return
  const value = (event.target as HTMLSelectElement).value
  const shape = canvasAppearances.find(candidate => candidate === value)
  const folds = { ...draft.value.folds }
  if (shape) folds[id] = shape
  else delete folds[id]
  draft.value = { ...draft.value, folds }
}

function toggleNoteColors(event: Event) {
  if (draft.value) draft.value = { ...draft.value, noteColorsOnBoard: (event.target as HTMLInputElement).checked }
}

function useBoardDefaults() {
  if (draft.value) draft.value = { ...draft.value, preview: null }
}
</script>

<template>
  <div ref="root" class="card-content-layout" data-card-content-layout @tincanban:reveal-source="view = 'list'" @tincanban:reveal-notes="revealNotes">
    <div class="card-content-toolbar">
      <div class="card-content-views" role="group" aria-label="Card view">
        <button class="paper-text-button paper-tab" type="button" :aria-pressed="view === 'list'" @click="view = 'list'">List</button>
        <button class="paper-text-button paper-tab" type="button" :aria-pressed="view === 'canvas'" @click="view = 'canvas'">Canvas</button>
      </div>
      <div v-if="draft" class="card-content-views">
        <button class="button button-small button-quiet" type="button" :disabled="saving" @click="cancel">Cancel layout</button>
        <button class="button button-small" type="button" :disabled="saving" @click="saveLayout">Save layout</button>
      </div>
      <button v-else-if="save && view === 'canvas'" class="paper-text-button paper-toolbar-button" type="button" @click="begin">Edit layout</button>
    </div>
    <slot name="actions" />
    <p v-if="draft" class="canvas-save-status" role="status">{{ saving ? "Saving layout…" : error }}</p>

    <div v-if="view === 'list'" class="card-content-list">
      <template v-for="node in listNodes" :key="node.id">
        <section v-if="node.kind === 'group'" class="card-list-group">
          <h3>{{ node.title }}</h3>
          <div v-for="block in node.blocks" :key="block.id" class="card-list-member">
            <slot :block="block" :compact="false" />
          </div>
        </section>
        <slot v-else :block="node" :compact="false" />
      </template>
    </div>

    <CardCanvas v-else ref="canvas" :nodes="nodes" :layout="layout" :editing="Boolean(draft)" :busy="saving" :can-discuss="canDiscuss"
      @move="move" @ungroup="ungroup" @discuss="emit('discuss', $event)">
      <template #default="{ block }"><slot :block="block" :compact="true" /></template>
    </CardCanvas>

    <div v-if="draft && view === 'canvas'" class="card-layout-settings">
      <fieldset :disabled="saving">
        <legend>On the board card</legend>
        <label v-for="block in previewOptions" :key="block.id" class="card-layout-choice">
          <input type="checkbox" :checked="preview.includes(block.id)" :aria-label="`Show ${block.title} on board`"
            @change="setPreview(block.id, $event)" />
          {{ block.title }}
        </label>
        <label v-if="blocks.some(block => block.kind === 'sticky')" class="card-layout-choice">
          <input type="checkbox" :checked="draft.noteColorsOnBoard" @change="toggleNoteColors" /> Show note colors on board
        </label>
        <button class="button button-small button-quiet" type="button" :disabled="draft.preview === null" @click="useBoardDefaults">Use board defaults</button>
      </fieldset>
      <fieldset v-if="appearanceOptions.length" :disabled="saving">
        <legend>Canvas appearance</legend>
        <label v-for="block in appearanceOptions" :key="block.id" class="card-layout-choice">
          {{ block.title }}
          <select :aria-label="`Show ${block.title} as`" :value="draft.folds?.[block.id] ?? ''" @change="setFigure(block.id, $event)">
            <option value="">Default</option>
            <option value="full">Full paper</option>
            <option value="strip">Folded strip</option>
            <option value="dot">Dot</option>
            <template v-if="block.kind === 'sticky' || block.kind === 'sheet'">
              <option v-for="shape in paperFolds" :key="shape" :value="shape">{{ shape }}</option>
            </template>
          </select>
        </label>
      </fieldset>
      <fieldset :disabled="saving">
        <legend>Group blocks</legend>
        <label v-for="block in ungrouped" :key="block.id" class="card-layout-choice">
          <input v-model="selected" type="checkbox" :value="block.id" :aria-label="`Select ${block.title} for grouping`" />
          {{ block.title }}
        </label>
        <label class="card-layout-group-name">Group name <input v-model="groupName" maxlength="120" /></label>
        <button class="button button-small" type="button" :disabled="selected.length < 2 || !groupName.trim()" @click="group">Group selected</button>
      </fieldset>
    </div>
  </div>
</template>

<style scoped>
.card-content-layout, .card-content-list { display: grid; gap: var(--space-2); min-width: 0; }
.card-content-toolbar, .card-content-views { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.card-content-toolbar { justify-content: space-between; }
.card-content-views { gap: 0; }
.card-content-views [aria-pressed] { min-height: var(--control-size-compact); padding: var(--space-1) var(--space-3); }
.canvas-save-status { font-size: var(--text-sm, 0.875rem); min-height: 1lh; margin: 0; }
.card-list-group { border-inline-start: 1px solid var(--line); padding-inline-start: var(--space-3); }
.card-list-group h3 { margin: 0; }
.card-list-member { padding-block: var(--space-2); }
.card-layout-settings { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); gap: var(--space-3); }
.card-layout-settings fieldset { min-width: 0; }
.card-layout-settings button { margin-block-start: var(--space-2); }
.card-layout-choice, .card-layout-group-name { display: flex; align-items: center; gap: var(--space-2); padding-block: var(--space-1); }
.card-layout-choice input { width: auto; flex: none; }
.card-layout-group-name input { min-width: 0; }
</style>
