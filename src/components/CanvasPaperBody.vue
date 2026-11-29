<script setup lang="ts">
import type { PaperFigure } from "../domain/cardCanvas"
import type { CardCanvasNode, CardContentBlock } from "../ui/cardCanvasBlocks"
import CanvasPaperFigure from "./CanvasPaperFigure.vue"
import CanvasPaperHeading from "./CanvasPaperHeading.vue"

defineProps<{ node: CardCanvasNode; canDiscuss?: boolean; figureFor: (block: CardContentBlock) => PaperFigure | undefined }>()
const emit = defineEmits<{ open: [id: string]; discuss: [block: CardContentBlock] }>()
defineSlots<{ default(props: { block: CardContentBlock }): unknown }>()
</script>

<template>
  <div class="canvas-block-content">
    <template v-if="node.kind === 'group'">
      <section v-for="block in node.blocks" :key="block.id" class="canvas-member"
        :data-paper-color="block.kind === 'sticky' ? block.color : undefined">
        <CanvasPaperFigure v-if="figureFor(block)" :title="block.title" :shape="figureFor(block)!"
          :count="block.kind === 'correspondence' ? block.count : undefined" @open="emit('open', block.id)" />
        <template v-else>
          <CanvasPaperHeading :title="block.title" :can-discuss="canDiscuss" member @discuss="emit('discuss', block)" />
          <div class="canvas-member-content"><slot :block="block" /></div>
        </template>
      </section>
    </template>
    <slot v-else :block="node" />
  </div>
</template>

<style scoped>
.canvas-block-content { padding: 0 var(--space-2) var(--space-2); }
.canvas-member + .canvas-member { border-top: 1px solid #ddd8c9; }
.canvas-member-content { padding: 0 var(--space-2) var(--space-2); }
</style>
