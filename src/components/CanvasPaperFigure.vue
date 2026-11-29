<script setup lang="ts">
import type { PaperFigure } from "../domain/cardCanvas"

defineProps<{ title: string; shape: PaperFigure; count?: number }>()
const emit = defineEmits<{ open: [] }>()
</script>

<template>
  <button class="canvas-paper-figure" type="button" :title="title" :aria-label="`Open ${title}`" @click="emit('open')">
    <span class="paper-shape" :data-fold="shape" aria-hidden="true"></span>
    <span v-if="count && shape !== 'dot'" class="paper-figure-count">{{ count }}</span>
  </button>
</template>

<style scoped>
.canvas-paper-figure {
  appearance: none;
  position: relative;
  display: inline-grid;
  min-width: var(--control-size);
  min-height: var(--control-size);
  padding: var(--space-1);
  place-items: center;
  border: 0;
  border-image-source: none !important;
  background: transparent;
  box-shadow: none;
  color: var(--ink);
}
.canvas-paper-figure:hover .paper-shape { transform: translateY(-1px); }
.paper-shape {
  --figure-color: var(--paper-color, #e5d7b3);
  --figure-ink: var(--paper-ink, #514b38);
  --face: color-mix(in srgb, var(--figure-color) 62%, var(--figure-ink));
  --lit: color-mix(in srgb, var(--figure-color), #fffdf6 34%);
  --shade: color-mix(in srgb, var(--figure-color), var(--figure-ink) 66%);
  display: block;
  position: relative;
  width: 56px;
  height: 44px;
  background: var(--face);
}
.paper-shape::before, .paper-shape::after { position: absolute; inset: 0; content: ""; }
.paper-shape::before { background: var(--lit); }
.paper-shape::after { background: var(--shade); }
[data-fold="dot"] { width: 12px; height: 12px; border-radius: 50%; background: var(--figure-ink); }
[data-fold="dot"]::before, [data-fold="dot"]::after { content: none; }
[data-fold="crane"] { clip-path: polygon(0 42%, 16% 24%, 25% 30%, 34% 47%, 65% 2%, 58% 44%, 90% 32%, 100% 16%, 96% 46%, 76% 60%, 60% 64%, 40% 90%, 24% 66%, 13% 48%); }
[data-fold="crane"]::before { clip-path: polygon(34% 47%, 65% 2%, 58% 44%, 60% 64%, 40% 90%); }
[data-fold="crane"]::after { clip-path: polygon(58% 44%, 90% 32%, 100% 16%, 96% 46%, 76% 60%, 60% 64%); }
[data-fold="boat"] { clip-path: polygon(0 65%, 20% 67%, 50% 3%, 54% 55%, 69% 25%, 86% 65%, 100% 64%, 83% 92%, 18% 92%); }
[data-fold="boat"]::before { clip-path: polygon(20% 67%, 50% 3%, 54% 55%, 55% 69%); }
[data-fold="boat"]::after { clip-path: polygon(0 65%, 55% 69%, 100% 64%, 83% 92%, 18% 92%); }
[data-fold="diamond"] { width: 43px; clip-path: polygon(50% 0, 100% 43%, 50% 100%, 0 43%); }
[data-fold="diamond"]::before { clip-path: polygon(50% 0, 50% 58%, 0 43%); }
[data-fold="diamond"]::after { clip-path: polygon(50% 58%, 100% 43%, 50% 100%); }
[data-fold="envelope"] { width: 51px; height: 34px; clip-path: polygon(0 4%, 100% 0, 100% 100%, 0 96%); }
[data-fold="envelope"]::before { clip-path: polygon(0 7%, 50% 68%, 100% 5%); }
[data-fold="envelope"]::after { clip-path: polygon(0 96%, 50% 50%, 100% 100%); }
[data-fold="folder"] { width: 52px; height: 37px; clip-path: polygon(3% 3%, 42% 3%, 53% 23%, 100% 23%, 93% 100%, 0 96%); }
[data-fold="folder"]::before { clip-path: polygon(3% 3%, 42% 3%, 53% 23%, 3% 23%); }
[data-fold="folder"]::after { clip-path: polygon(0 96%, 9% 36%, 100% 23%, 93% 100%); }
.paper-figure-count { position: absolute; inset: auto var(--space-2) var(--space-2) auto; color: #171717; background: #fff8e4; font: 650 .64rem/1.1 system-ui, sans-serif; }
</style>
