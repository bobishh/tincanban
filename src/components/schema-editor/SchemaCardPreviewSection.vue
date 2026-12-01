<script setup lang="ts">
import { computed } from "vue";
import { boardCardPreview } from "../../domain/cardPresentation";
import type { BoardSchemaDraft } from "../../domain/schema";

const props = defineProps<{ modelValue: BoardSchemaDraft; disabled?: boolean }>();
const emit = defineEmits<{ "update:modelValue": [value: BoardSchemaDraft] }>();

const preview = computed(() => boardCardPreview(props.modelValue));
const previewFields = computed(() => props.modelValue.fields.flatMap(field => {
  const { id, title } = field;
  const presentation = props.modelValue.cardPresentation;
  return id && id !== presentation?.narrativeFieldId && !presentation?.titleFieldIds?.includes(id) ? [{ id, title }] : [];
}));
const previewOptions = [["description", "Description"], ["noteColors", "Sticky note colors"], ["files", "File count"], ["subitems", "Subitem count"]] as const;

function updatePreview(key: (typeof previewOptions)[number][0], event: Event) {
  const cardPreview = { ...preview.value, [key]: (event.target as HTMLInputElement).checked };
  emit("update:modelValue", { ...props.modelValue, settings: { ...props.modelValue.settings, cardPreview } });
}

function updatePreviewField(id: string, event: Event) {
  const cardPresentation = props.modelValue.cardPresentation;
  const ids = new Set(cardPresentation?.summaryFieldIds);
  if ((event.target as HTMLInputElement).checked) ids.add(id);
  else ids.delete(id);
  emit("update:modelValue", { ...props.modelValue, cardPresentation: { ...cardPresentation, summaryFieldIds: [...ids] } });
}

</script>

<template>
  <section class="schema-section" aria-label="Card preview">
    <fieldset class="schema-preview-choices" :disabled="disabled">
      <legend>Shown on board cards</legend>
      <label v-for="[key, label] in previewOptions" :key="key">
        <input type="checkbox" :checked="preview[key]" @change="updatePreview(key, $event)" />
        {{ label }}
      </label>
      <label v-for="field in previewFields" :key="field.id">
        <input type="checkbox" :checked="modelValue.cardPresentation?.summaryFieldIds?.includes(field.id) ?? false" @change="updatePreviewField(field.id, $event)" />
        {{ field.title }}
      </label>
    </fieldset>
  </section>
</template>

<style scoped>
.schema-preview-choices { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr)); gap: var(--space-1) var(--space-3); padding: 0; border: 0; }
.schema-preview-choices label { display: flex; align-items: center; gap: var(--space-2); padding-block: var(--space-1); }
.schema-preview-choices legend { margin-block-end: var(--space-1); }
</style>
