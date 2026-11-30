<script setup lang="ts">
defineProps<{ error: string; loading: boolean; approvalRequired: boolean }>()
defineEmits<{ authorize: [] }>()
</script>

<template>
  <section class="startup-screen identity-board-loading" role="region" aria-label="Loading your boards" :aria-busy="loading">
    <div class="identity-board-loading-content">
      <span class="startup-status-mark" aria-hidden="true">
        <span v-if="error">!</span>
        <template v-else><span v-for="dot in 3" :key="dot" class="startup-status-dot"></span></template>
      </span>
      <h1>Your boards</h1>
      <div class="identity-board-loading-copy" :role="error ? 'alert' : 'status'" aria-live="polite">
        <p>{{ error || 'Loading your boards…' }}</p>
      </div>
      <button v-if="approvalRequired" class="button" type="button" :disabled="loading" @click="$emit('authorize')">Connect board access</button>
    </div>
  </section>
</template>

<style scoped>
.identity-board-loading { padding: max(var(--space-5), var(--safe-top)) max(var(--site-gutter), var(--safe-right)) max(var(--space-5), var(--safe-bottom)) max(var(--site-gutter), var(--safe-left)); overflow-y: auto; color: var(--ink); }
.identity-board-loading-content { width: min(560px, 100%); margin-block: auto; display: grid; gap: var(--space-5); text-align: center; }
.identity-board-loading .startup-status-mark { height: var(--space-6); }
.identity-board-loading h1 { margin: 0; font: 700 2rem/1.2 var(--site-font-sans); }
.identity-board-loading-copy { min-height: 3em; font: 400 1rem/1.5 var(--site-font-sans); overflow-wrap: anywhere; }
.identity-board-loading-copy p { margin: 0; }
.identity-board-loading .button { justify-self: center; color: var(--ink); }
</style>
