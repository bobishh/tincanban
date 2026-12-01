<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue"
import { paperFolds, type CardCanvas as Layout, type CanvasPosition } from "../domain/cardCanvas"
import { defaultPaperFigure, groupCardBlocks, type CardContentBlock } from "../ui/cardCanvasBlocks"
import CardCanvas from "./CardCanvas.vue"
import CanvasPaperFigure from "./CanvasPaperFigure.vue"

const props = defineProps<{
  canvasOpen: boolean
  listView: "overview" | "materials"
  blocks: CardContentBlock[]
  layout?: Layout
  focusNotes?: boolean
  save?: (value: Layout, expected: Layout | null) => Promise<void>
  canDiscuss?: boolean
}>()
const emit = defineEmits<{ discuss: [block: CardContentBlock]; revealList: [fieldId?: string] }>()
defineSlots<{ default(props: { block: CardContentBlock; compact: boolean }): unknown; actions(props: { inCanvas: boolean }): unknown }>()

const root = useTemplateRef<HTMLElement>("root")
const draft = shallowRef<Layout>()
const expected = shallowRef<Layout | null>(null)
const canvas = useTemplateRef<{ positions: () => CanvasPosition[] }>("canvas")
const selected = ref<string[]>([])
const groupName = ref("")
const saving = ref(false)
const error = ref("")
const pendingPositions = shallowRef<CanvasPosition[]>([])
const moving = ref(false)
const moveError = ref("")
const settingsPages = [["paper", "Paper"], ["groups", "Groups"]] as const
const settingsPage = ref<(typeof settingsPages)[number][0]>("paper")
const paperId = ref("")
const layout = computed(() => draft.value ?? (pendingPositions.value.length ? withPositions(props.layout, pendingPositions.value) : props.layout))
const canvasBlocks = computed(() => props.blocks.filter(block => block.kind !== "files"))
const nodes = computed(() => groupCardBlocks(canvasBlocks.value, layout.value?.groups ?? []))
const listNodes = computed(() => {
  const arranged = groupCardBlocks(props.blocks, props.layout?.groups ?? [])
  if (props.listView === "overview") return arranged.filter(node => node.kind !== "group" && node.overview)
  return arranged.filter(node => node.kind === "group" || (node.kind !== "file" && !node.overview))
})
const ungrouped = computed(() => nodes.value.filter(node => node.kind !== "group"))
const appearanceOptions = computed(() => nodes.value.flatMap(node => node.kind === "group" ? [node, ...node.blocks] : [node]))
const paper = computed(() => appearanceOptions.value.find(node => node.id === paperId.value) ?? appearanceOptions.value[0])
const defaultShape = computed(() => paper.value && defaultPaperFigure(paper.value))
const paperStyles = computed(() => {
  const styles = [["full", "Full paper"], ["strip", "Folded strip"], ["dot", "Dot"]] as const
  const figureNames = { crane: "Crane", boat: "Boat", diamond: "Diamond" }
  const automatic = defaultShape.value === "envelope" ? [["", "Envelope"]] as const
    : defaultShape.value === "folder" ? [["", "Folder"]] as const : []
  return [...automatic, ...styles, ...paperFolds.map(shape => [shape, figureNames[shape]] as const)]
})
const selectedStyle = computed(() => {
  const saved = paper.value && draft.value?.folds?.[paper.value.id]
  if (saved) return saved
  const shape = defaultShape.value
  return shape === "envelope" || shape === "folder" ? "" : shape ?? "full"
})

async function revealNotes() {
  emit("revealList")
  await nextTick()
  const note = root.value?.querySelector<HTMLElement>("[data-paper-color] h3")
  note?.focus({ preventScroll: true })
  note?.scrollIntoView({ block: "center" })
}
onMounted(() => { if (props.focusNotes) void revealNotes() })
watch(() => props.focusNotes, visible => { if (visible) void revealNotes() })

function findMaterial(event: Event) {
  const select = event.target as HTMLSelectElement
  const destination = root.value?.querySelector<HTMLElement>(`[data-card-material="${CSS.escape(select.value)}"]`)
  destination?.focus({ preventScroll: true })
  destination?.scrollIntoView({ block: "start" })
  select.value = ""
}

function begin() {
  if (!props.save || !canvas.value || saving.value || moving.value) return
  expected.value = props.layout ?? null
  const saved = props.layout
  const positions = new Map(saved?.positions.map(position => [position.id, position]))
  for (const position of canvas.value.positions()) positions.set(position.id, position)
  draft.value = { ...saved, positions: [...positions.values()], groups: saved?.groups ?? [], preview: saved?.preview ?? null }
  settingsPage.value = "paper"
  paperId.value = ""
  moveError.value = ""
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

function withPositions(saved: Layout | undefined, changes: CanvasPosition[]): Layout {
  const layout = saved ?? { positions: [], groups: [], preview: null }
  const positions = new Map(layout.positions.map(position => [position.id, position]))
  for (const position of changes) positions.set(position.id, position)
  return { ...layout, positions: [...positions.values()] }
}

async function move(position: CanvasPosition) {
  const save = props.save
  if (saving.value || !save) return
  const current = layout.value?.positions.find(entry => entry.id === position.id)
  if (current?.x === position.x && current.y === position.y) return
  if (draft.value) {
    draft.value = withPositions(draft.value, [position])
    return
  }
  moveError.value = ""
  pendingPositions.value = [...pendingPositions.value.filter(entry => entry.id !== position.id), position]
  if (moving.value) return

  moving.value = true
  let observed = props.layout
  let saved = observed
  try {
    while (pendingPositions.value.length) {
      if (props.layout !== observed) saved = observed = props.layout
      const batch = pendingPositions.value
      const next = withPositions(saved, batch)
      try {
        await save(next, saved ?? null)
        saved = next
      } catch {
        moveError.value = "Could not move the block. Try dragging it again."
      }
      await nextTick()
      // Keep newer destinations for blocks moved again during this write.
      const processed = new Set(batch)
      pendingPositions.value = pendingPositions.value.filter(entry => !processed.has(entry))
    }
  } finally { moving.value = false }
}

function group() {
  if (!draft.value) return
  const blocks = ungrouped.value.filter(node => selected.value.includes(node.id)).map(node => node.id)
  const title = groupName.value.trim()
  if (!title || blocks.length < 2) return
  const id = `group:${crypto.randomUUID()}`
  const firstPosition = draft.value.positions.find(position => position.id === blocks[0]) ?? canvas.value?.positions().find(position => position.id === blocks[0])
  draft.value = { ...draft.value, groups: [...draft.value.groups, { id, title, blocks }] }
  if (firstPosition) draft.value = withPositions(draft.value, [{ ...firstPosition, id }])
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

function setFigure(shape: (typeof paperStyles.value)[number][0]) {
  if (!draft.value || !paper.value) return
  const id = paper.value.id
  const folds = { ...draft.value.folds }
  if (shape && shape !== (defaultShape.value ?? "full")) folds[id] = shape
  else delete folds[id]
  draft.value = { ...draft.value, folds }
}

</script>

<template>
  <div ref="root" class="card-content-layout" :class="{ 'card-content-full': canvasOpen }" data-card-content-layout @tincanban:reveal-source="emit('revealList', ($event as CustomEvent<string>).detail)" @tincanban:reveal-notes="revealNotes">

    <section v-if="!canvasOpen" class="card-content-list" :aria-label="listView === 'overview' ? 'Card details' : 'Card materials'">
      <div v-if="listView === 'materials' && listNodes.length > 1" class="card-materials-index">
        <select class="paper-toolbar-select" aria-label="Find material" @change="findMaterial">
          <option value="">Find material</option>
          <option v-for="node in listNodes" :key="node.id" :value="node.id">{{ node.title }}</option>
        </select>
      </div>
      <div v-for="node in listNodes" :key="node.id" :class="{ 'card-list-group': node.kind === 'group' }"
        :data-card-material="listView === 'materials' ? node.id : undefined" :tabindex="listView === 'materials' ? -1 : undefined">
        <template v-if="node.kind === 'group'">
          <h3>{{ node.title }}</h3>
          <div v-for="block in node.blocks" :key="block.id" class="card-list-member">
            <slot :block="block" :compact="false" />
          </div>
        </template>
        <slot v-else :block="node" :compact="false" />
      </div>
      <slot name="actions" :in-canvas="false" />
    </section>

    <CardCanvas v-else ref="canvas" :nodes="nodes" :layout="layout" :movable="Boolean(save)" :busy="saving" :can-discuss="canDiscuss"
      @move="move" @discuss="emit('discuss', $event)">
      <template #default="{ block }"><slot :block="block" :compact="true" /></template>
      <template #controls>
        <button v-if="save" class="paper-text-button paper-toolbar-button layout-trigger" type="button" :aria-expanded="Boolean(draft)"
          :disabled="saving || moving" @click="draft ? cancel() : begin()">Edit layout</button>
        <slot name="actions" :in-canvas="true" />
      </template>
    </CardCanvas>

    <p v-if="canvasOpen && moveError" class="canvas-move-error" role="status">{{ moveError }}</p>
    <section v-if="draft && canvasOpen" class="card-layout-settings" aria-label="Layout settings">
      <div class="layout-sections" role="group" aria-label="Settings sections">
        <button v-for="[id, title] in settingsPages" :key="id" class="paper-text-button" type="button"
          :aria-pressed="id === settingsPage" @click="settingsPage = id">{{ title }}</button>
      </div>
      <div class="layout-settings-scroll" :key="settingsPage">
        <fieldset v-if="settingsPage === 'paper' && paper" :disabled="saving" aria-label="Paper appearance">
          <select class="layout-block-picker" aria-label="Paper block" :value="paper.id" @change="paperId = ($event.target as HTMLSelectElement).value">
            <option v-for="block in appearanceOptions" :key="block.id" :value="block.id">{{ block.title }}</option>
          </select>
          <div class="layout-paper-styles" :data-paper-color="paper.kind === 'sticky' ? paper.color : undefined">
            <button v-for="[style, title] in paperStyles" :key="style" class="layout-paper-choice paper-text-button" type="button"
              :aria-pressed="selectedStyle === style" @click="setFigure(style)">
              <CanvasPaperFigure v-if="style && style !== 'full'" :shape="style" title="Aa" preview />
              <CanvasPaperFigure v-else-if="!style && defaultShape" :shape="defaultShape" title="Aa" preview />
              <span v-else class="layout-paper-sample" aria-hidden="true"></span>
              {{ title }}
            </button>
          </div>
        </fieldset>
        <fieldset v-else-if="settingsPage === 'groups'" :disabled="saving" aria-label="Groups">
          <div v-for="entry in draft.groups" :key="entry.id" class="layout-existing-group">
            <span>{{ entry.title }}</span>
            <button class="paper-text-button" type="button" :aria-label="`Ungroup ${entry.title}`" @click="ungroup(entry.id)">Ungroup</button>
          </div>
          <label v-for="block in ungrouped" :key="block.id" class="card-layout-choice">
            <input v-model="selected" type="checkbox" :value="block.id" :aria-label="`Select ${block.title} for grouping`" />{{ block.title }}
          </label>
          <label class="card-layout-group-name" v-if="ungrouped.length > 1">Group name <input v-model="groupName" maxlength="120" /></label>
          <button v-if="ungrouped.length > 1" class="button button-small" type="button" :disabled="selected.length < 2 || !groupName.trim()" @click="group">Group selected</button>
        </fieldset>
      </div>
      <footer class="layout-settings-footer">
        <p v-if="saving || error" class="canvas-save-status" role="status">{{ saving ? "Saving layout…" : error }}</p>
        <button class="paper-text-button" type="button" :disabled="saving" @click="cancel">Cancel layout</button>
        <button class="button button-small" type="button" :disabled="saving" @click="saveLayout">Save layout</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.card-content-layout, .card-content-list { display: grid; gap: var(--space-2); min-width: 0; }
.card-content-list { width: min(100%, 74ch); gap: var(--space-4); font-family: var(--site-font-sans), sans-serif; }
.card-materials-index { position: sticky; inset-block-start: 0; z-index: 1; background: var(--panel); padding-block-end: var(--space-2); }
.card-materials-index select { width: min(100%, 20rem); }
[data-card-material] { min-width: 0; scroll-margin-block-start: calc(var(--control-size-compact) + var(--space-2)); }
[data-card-material] + [data-card-material] { border-block-start: 1px solid var(--soft); padding-block-start: var(--space-3); }
.card-content-full { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; gap: 0; }
.canvas-save-status, .canvas-move-error { color: #852f25; font-size: .75rem; margin: 0; }
.canvas-save-status { flex-basis: 100%; }
.canvas-move-error { position: absolute; z-index: 2; inset-inline-start: var(--space-3); inset-block-end: var(--space-3); background: var(--panel); padding: var(--space-2); border: 1px solid #852f25; }
.card-list-group { border-inline-start: 1px solid var(--line); padding-inline-start: var(--space-3); }
.card-list-group h3 { margin: 0; }
.card-list-member { padding-block: var(--space-2); }
.layout-trigger[aria-expanded="true"] { background: var(--soft); }
.card-layout-settings { position: absolute; z-index: 2; inset-inline-end: var(--space-3); inset-block-end: var(--space-3); width: min(350px, calc(100% - var(--space-6))); max-height: 65%; display: flex; flex-direction: column; border: 1px solid #817b67; background: var(--panel); color: var(--ink); box-shadow: 3px 4px #30291a24; font: 400 .75rem/1.4 system-ui, sans-serif; }
.layout-sections, .layout-settings-footer { display: flex; gap: var(--space-1); flex: none; padding: var(--space-1) var(--space-2); }
.layout-sections { border-block-end: 1px solid #d0cab9; }
.layout-sections button { flex: 1; }
.layout-sections button[aria-pressed="true"], .layout-paper-choice[aria-pressed="true"] { background: #f0e6c8; }
.layout-settings-scroll { min-height: 0; overflow: auto; overscroll-behavior: contain; padding: var(--space-3); }
.layout-settings-scroll fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.layout-settings-footer { justify-content: flex-end; flex-wrap: wrap; align-items: center; border-block-start: 1px solid #d0cab9; }
.layout-block-picker { width: 100%; }
.layout-paper-styles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-1); margin-block-start: var(--space-2); }
.layout-paper-choice { display: grid; grid-template-rows: var(--control-size-compact) auto; place-items: center; min-width: 0; border: 1px solid #d0cab9; padding: var(--space-1); font-size: .66rem; -webkit-tap-highlight-color: transparent; }
.layout-paper-choice[aria-pressed="true"] { border-color: #817b67; box-shadow: inset 0 -2px #817b67; }
.layout-paper-choice:focus-visible, .layout-sections button:focus-visible { outline: 2px solid var(--ink); outline-offset: -2px; }
.layout-paper-sample { width: 27px; height: 34px; border: 1px solid #877859; background: var(--paper-color, #fffaf0); }
.layout-existing-group, .card-layout-choice, .card-layout-group-name { display: flex; align-items: center; gap: var(--space-2); padding-block: var(--space-1); }
.layout-existing-group { justify-content: space-between; border-block-end: 1px solid #d0cab9; }
.card-layout-choice input { width: auto; flex: none; }
.card-layout-group-name input { min-width: 0; flex: 1; }
@media (max-width: 600px) {
  .card-layout-settings { inset-inline: var(--space-1); inset-block-end: var(--space-1); width: auto; max-height: 48%; }
}
</style>
