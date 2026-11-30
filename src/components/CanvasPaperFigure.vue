<script setup lang="ts">
import type { PaperFigure } from "../domain/cardCanvas"

defineProps<{ title: string; shape: PaperFigure; count?: number; preview?: boolean; unfolding?: boolean }>()
const emit = defineEmits<{ open: [] }>()
</script>

<template>
  <component :is="preview ? 'span' : 'button'" class="canvas-paper-figure" :class="{ 'canvas-paper-strip': shape === 'strip', 'canvas-paper-preview': preview, 'canvas-paper-dot': shape === 'dot' && !preview, 'canvas-paper-origami': shape !== 'strip' && shape !== 'dot' && !preview }"
    :type="preview ? undefined : 'button'" :title="preview ? undefined : title" :aria-label="preview ? undefined : `Open ${title}`"
    :aria-hidden="preview || undefined" :data-shape="shape" :data-unfolding="unfolding || undefined" @click="!preview && emit('open')">
    <span v-if="shape === 'strip'" class="paper-strip" data-fold="strip" aria-hidden="true"><span class="paper-ink">{{ title }}</span></span>
    <span v-else class="paper-shape" :data-fold="shape" aria-hidden="true"><span class="paper-outline"></span></span>
    <span v-if="shape === 'dot' && !preview" class="paper-dot-title">{{ title }}</span>
    <span v-if="count && shape !== 'dot'" class="paper-figure-count paper-ink">{{ count }}</span>
  </component>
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
.canvas-paper-dot { display: inline-flex; gap: var(--space-2); align-items: center; padding-inline: var(--space-2); max-width: 100%; }
.paper-dot-title { font: 660 .76rem/1.35 system-ui, sans-serif; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.paper-ink { transition: opacity 95ms linear; }
.canvas-paper-preview { min-width: 0; min-height: 0; padding: 0; }
.canvas-paper-strip { display: inline-flex; align-items: flex-start; max-width: 100%; padding: 0; }
.paper-strip {
  display: block;
  max-width: 100%;
  padding: var(--space-2) var(--space-4) var(--space-2) var(--space-3);
  overflow: hidden;
  position: relative;
  background: var(--canvas-stock, var(--paper-color, #fffaf0));
  color: #30291d;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 660 .76rem/1.4 system-ui, sans-serif;
  box-shadow: inset 0 0 0 1px var(--canvas-paper-edge, #867b635e);
}
.paper-strip::before { position: absolute; inset: auto 1px 1px; block-size: 2px; content: ""; background: #51371920; }
.paper-strip::after { position: absolute; inset: 0 0 0 auto; width: .86rem; content: ""; background: #fff6; clip-path: polygon(24% 0, 100% 0, 86% 79%, 0 100%); }
.paper-shape {
  --figure-color: var(--canvas-stock, var(--paper-color, #fffaf0));
  --figure-ink: var(--paper-ink, #514b38);
  --face: color-mix(in srgb, var(--figure-color) 62%, var(--figure-ink));
  --lit: color-mix(in srgb, var(--figure-color), #fffdf6 34%);
  --shade: color-mix(in srgb, var(--figure-color), var(--figure-ink) 66%);
  display: block;
  position: relative;
  width: 56px;
  height: 44px;
  transform-style: preserve-3d;
}
.paper-outline { position: absolute; inset: 0; background: var(--face); clip-path: var(--outline); }
.canvas-paper-origami { inline-size: var(--figure-width, 56px); block-size: var(--control-size); padding: 0; }
.canvas-paper-origami[data-shape="diamond"] { --figure-width: 43px; }
.canvas-paper-origami[data-shape="envelope"] { --figure-width: 51px; }
.canvas-paper-origami[data-shape="folder"] { --figure-width: 52px; }
.canvas-paper-origami .paper-shape {
  position: absolute; inset: 0 auto auto 0;
  transition: width var(--fold-duration) cubic-bezier(.36,.03,.24,1) var(--fold-lead),
    height var(--fold-duration) cubic-bezier(.36,.03,.24,1) var(--fold-lead);
}
.canvas-paper-origami .paper-outline {
  box-shadow: inset 0 0 0 1px var(--canvas-paper-edge);
  transition: clip-path var(--fold-duration) cubic-bezier(.36,.03,.24,1) var(--fold-lead),
    background var(--fold-duration) linear var(--fold-lead);
}
.canvas-paper-origami[data-unfolding] .paper-shape { width: var(--paper-width); height: var(--paper-height); }
.canvas-paper-origami[data-unfolding] .paper-outline { clip-path: var(--outline-flat); background: var(--figure-color); }
.canvas-paper-origami .paper-shape::before, .canvas-paper-origami .paper-shape::after {
  transition: transform var(--fold-duration) cubic-bezier(.36,.03,.24,1) var(--fold-lead),
    opacity var(--fold-duration) ease-in var(--fold-lead);
}
.canvas-paper-origami[data-unfolding] .paper-shape::before { transform: var(--wing-front, rotateX(-120deg)); opacity: 0; }
.canvas-paper-origami[data-unfolding] .paper-shape::after { transform: var(--wing-back, rotateX(120deg)); opacity: 0; }
@media (prefers-reduced-motion: reduce) {
  .canvas-paper-origami .paper-shape, .canvas-paper-origami .paper-outline,
  .canvas-paper-origami .paper-shape::before, .canvas-paper-origami .paper-shape::after { transition: none; }
}
.paper-shape::before, .paper-shape::after { position: absolute; inset: 0; content: ""; }
.paper-shape::before { background: var(--lit); }
.paper-shape::after { background: var(--shade); }
[data-fold="dot"] { width: 12px; height: 12px; flex: none; }
[data-fold="dot"] > .paper-outline { border-radius: 50%; background: var(--figure-ink); }
[data-fold="dot"]::before, [data-fold="dot"]::after { content: none; }
[data-fold="crane"] { --outline: polygon(0 42%, 16% 24%, 25% 30%, 34% 47%, 65% 2%, 58% 44%, 90% 32%, 100% 16%, 96% 46%, 76% 60%, 60% 64%, 40% 90%, 24% 66%, 13% 48%); --outline-flat: polygon(0 34%,0 0,15% 0,35% 0,65% 0,85% 0,100% 0,100% 20%,100% 40%,100% 100%,75% 100%,45% 100%,0 100%,0 68%); --wing-front: rotateY(-135deg); --wing-back: rotateY(145deg); }
[data-fold="crane"]::before { transform-origin: 50% 56%; clip-path: polygon(34% 47%, 65% 2%, 58% 44%, 60% 64%, 40% 90%); }
[data-fold="crane"]::after { transform-origin: 59% 55%; clip-path: polygon(58% 44%, 90% 32%, 100% 16%, 96% 46%, 76% 60%, 60% 64%); }
[data-fold="boat"] { --outline: polygon(0 65%, 20% 67%, 50% 3%, 54% 55%, 69% 25%, 86% 65%, 100% 64%, 83% 92%, 18% 92%); --outline-flat: polygon(0 75%,0 0,40% 0,52% 0,72% 0,100% 0,100% 75%,100% 100%,0 100%); }
[data-fold="boat"]::before { clip-path: polygon(20% 67%, 50% 3%, 54% 55%, 55% 69%); }
[data-fold="boat"]::after { transform-origin: 52% 66%; clip-path: polygon(0 65%, 55% 69%, 100% 64%, 83% 92%, 18% 92%); }
[data-fold="diamond"] { width: 43px; --outline: polygon(50% 0, 100% 43%, 50% 100%, 0 43%); --outline-flat: polygon(0 0,100% 0,100% 100%,0 100%); }
[data-fold="diamond"]::before { clip-path: polygon(50% 0, 50% 58%, 0 43%); }
[data-fold="diamond"]::after { clip-path: polygon(50% 58%, 100% 43%, 50% 100%); }
[data-fold="envelope"] { width: 51px; height: 34px; --outline: polygon(0 4%, 100% 0, 100% 100%, 0 96%); --outline-flat: polygon(0 0,100% 0,100% 100%,0 100%); }
[data-fold="envelope"]::before { transform-origin: top; clip-path: polygon(0 7%, 50% 68%, 100% 5%); }
[data-fold="envelope"]::after { clip-path: polygon(0 96%, 50% 50%, 100% 100%); }
[data-fold="folder"] { width: 52px; height: 37px; --outline: polygon(3% 3%, 42% 3%, 53% 23%, 100% 23%, 93% 100%, 0 96%); --outline-flat: polygon(0 0,42% 0,53% 0,100% 0,100% 100%,0 100%); }
[data-fold="folder"]::before { clip-path: polygon(3% 3%, 42% 3%, 53% 23%, 3% 23%); }
[data-fold="folder"]::after { clip-path: polygon(0 96%, 9% 36%, 100% 23%, 93% 100%); }
.paper-figure-count { position: absolute; inset: auto var(--space-2) var(--space-2) auto; color: #171717; background: #fff8e4; font: 650 .64rem/1.1 system-ui, sans-serif; }
</style>
