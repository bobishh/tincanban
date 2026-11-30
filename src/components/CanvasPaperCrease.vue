<script setup lang="ts">
defineProps<{ panels: number[]; index?: number }>()
</script>

<template>
  <div class="paper-crease" :data-return="(index ?? 0) % 2 === 0 || undefined" :style="{ height: `${panels[index ?? 0]}px` }">
    <div class="paper-crease-face"></div>
    <CanvasPaperCrease v-if="(index ?? 0) + 1 < panels.length" :panels="panels" :index="(index ?? 0) + 1" />
  </div>
</template>

<style scoped>
.paper-crease {
  position: absolute;
  inset: 0 0 auto;
  transform-style: preserve-3d;
}
.paper-crease > .paper-crease {
  inset-block-start: 100%;
  transform-origin: top;
  rotate: x var(--crease-angle, 179deg);
  transition: rotate var(--fold-duration) cubic-bezier(.36,.03,.24,1) var(--fold-lead, 0ms);
}
.paper-crease > .paper-crease[data-return] { rotate: x calc(-1 * var(--crease-angle, 179deg)); }
.paper-crease-face {
  position: absolute;
  inset: 0;
  background: var(--canvas-stock);
  border-image-source: none !important;
  border-inline: 1px solid var(--canvas-paper-edge);
  border-block-end: 1px solid color-mix(in srgb, var(--canvas-paper-edge) 38%, transparent);
}
.paper-crease:not(.paper-crease .paper-crease) > .paper-crease-face { border-block-start: 1px solid var(--canvas-paper-edge); }
.paper-crease:not(:has(> .paper-crease)) > .paper-crease-face { border-block-end-color: var(--canvas-paper-edge); }
@media (prefers-reduced-motion: reduce) {
  .paper-crease > .paper-crease { transition: none; }
}
</style>
