<script setup lang="ts">
import type { PaperFigure } from "../domain/cardCanvas"
import type { CardCanvasNode, CardContentBlock } from "../ui/cardCanvasBlocks"
import CanvasPaperHeading from "./CanvasPaperHeading.vue"
import CanvasPaperSurface from "./CanvasPaperSurface.vue"

defineProps<{ node: CardCanvasNode; canDiscuss?: boolean; unfoldedMember?: string; figureFor: (block: CardContentBlock) => PaperFigure | undefined }>()
const emit = defineEmits<{ open: [id: string]; discuss: [block: CardContentBlock]; motion: [duration: number] }>()
defineSlots<{ default(props: { block: CardContentBlock }): unknown }>()
</script>

<template>
  <div class="canvas-block-content">
    <template v-if="node.kind === 'group'">
      <section v-for="block in node.blocks" :key="block.id" class="canvas-member"
        :data-paper-color="block.kind === 'sticky' ? block.color : undefined">
        <CanvasPaperSurface :title="block.title" :figure="figureFor(block)" :unfolded="block.id === unfoldedMember"
          :count="block.kind === 'correspondence' ? block.count : undefined" @unfold="emit('open', block.id)" @motion="emit('motion', $event)">
          <CanvasPaperHeading :title="block.title" :can-discuss="canDiscuss && block.kind !== 'history' && block.kind !== 'originals'" member @discuss="emit('discuss', block)" />
          <div class="canvas-member-content"><slot :block="block" /></div>
        </CanvasPaperSurface>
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
