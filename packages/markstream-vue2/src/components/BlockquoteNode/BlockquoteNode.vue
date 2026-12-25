<script setup lang="ts">
import { isUnsafeHtmlUrl } from 'stream-markdown-parser'
import { computed, getCurrentInstance } from 'vue-demi'
import { isLegacyVue26Vm } from '../../utils/vue26'
import NodeRenderer from '../NodeRenderer'
import LegacyNodesRenderer from '../NodeRenderer/LegacyNodesRenderer.vue'

interface NodeChild {
  type: string
  raw: string
  [key: string]: unknown
}

interface BlockquoteNode {
  type: 'blockquote'
  children: NodeChild[]
  raw: string
  cite?: string
}

const props = defineProps<{
  node: BlockquoteNode
  indexKey: string | number
  typewriter?: boolean
  customId?: string
}>()

defineEmits<{
  copy: [text: string]
}>()

const instance = getCurrentInstance()
const nestedRenderer = computed(() => {
  const vm = instance?.proxy as any
  return isLegacyVue26Vm(vm) ? LegacyNodesRenderer : NodeRenderer
})
const safeCite = computed(() => {
  const raw = props.node.cite
  return typeof raw === 'string' && raw.trim() && !isUnsafeHtmlUrl(raw, { tagName: 'blockquote', attrName: 'cite' })
    ? raw
    : undefined
})
</script>

<template>
  <blockquote class="blockquote" dir="auto" :cite="safeCite">
    <component
      :is="nestedRenderer"
      :index-key="`blockquote-${props.indexKey}`"
      :nodes="props.node.children || []"
      :custom-id="props.customId"
      :typewriter="props.typewriter"
      @copy="$emit('copy', $event)"
    />
  </blockquote>
</template>

<style scoped>
.blockquote {
  font-weight: 500;
  font-style: italic;
  border-left: 0.25rem solid var(--blockquote-border-color,#e2e8f0);
  quotes: "\201C" "\201D" "\2018" "\2019";
  margin: 1.6em 0;
  padding-left: 1em;
}

.blockquote ::v-deep .markdown-renderer {
  content-visibility: visible;
  contain: content;
  contain-intrinsic-size: 0px 0px;
}
</style>
