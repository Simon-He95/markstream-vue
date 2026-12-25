<script setup lang="ts">
import { sanitizeHtmlAttrs } from 'stream-markdown-parser'
import { computed } from 'vue-demi'
import { getCustomNodeComponents } from '../../utils/nodeComponents'
import CheckboxNode from '../CheckboxNode'
import EmphasisNode from '../EmphasisNode'
import HardBreakNode from '../HardBreakNode'
import HeadingNode from '../HeadingNode'
import ImageNode from '../ImageNode'
import InlineCodeNode from '../InlineCodeNode'
import InsertNode from '../InsertNode'
import LinkNode from '../LinkNode'
import ListNode from '../ListNode'
import { MathBlockNodeAsync, MathInlineNodeAsync } from '../NodeRenderer/asyncComponent'
import FallbackComponent from '../NodeRenderer/FallbackComponent.vue'
import ParagraphNode from '../ParagraphNode'
import ReferenceNode from '../ReferenceNode'
import StrikethroughNode from '../StrikethroughNode'
import StrongNode from '../StrongNode'
import SubscriptNode from '../SubscriptNode'
import SuperscriptNode from '../SuperscriptNode'
import TableNode from '../TableNode'
import TextNode from '../TextNode'

interface VmrContainerNode {
  type: 'vmr_container'
  name: string
  attrs?: Record<string, string>
  children: { type: string, raw: string }[]
  raw: string
}

const props = defineProps<{ node: VmrContainerNode, indexKey: number | string, isDark?: boolean, typewriter?: boolean, customId?: string }>()

// Build CSS class from container name
const containerClass = computed(() => `vmr-container vmr-container-${props.node.name}`)
const safeAttrs = computed(() => {
  if (!props.node.attrs)
    return undefined
  const cleaned = sanitizeHtmlAttrs(props.node.attrs, 'safe', 'div')
  return Object.keys(cleaned).length > 0 ? cleaned : undefined
})
const overrides = getCustomNodeComponents(props.customId)

const nodeComponents = {
  // Inline nodes (used inside paragraphs)
  text: TextNode,
  paragraph: ParagraphNode,
  heading: HeadingNode,
  inline_code: InlineCodeNode,
  link: LinkNode,
  image: ImageNode,
  strong: StrongNode,
  emphasis: EmphasisNode,
  strikethrough: StrikethroughNode,
  insert: InsertNode,
  subscript: SubscriptNode,
  superscript: SuperscriptNode,
  checkbox: CheckboxNode,
  checkbox_input: CheckboxNode,
  hardbreak: HardBreakNode,
  math_inline: MathInlineNodeAsync,
  reference: ReferenceNode,
  list: ListNode,
  math_block: MathBlockNodeAsync,
  table: TableNode,
  // Custom overrides
  ...overrides,
}

function getNodeComponent(type: string) {
  return Object.prototype.hasOwnProperty.call(nodeComponents, type)
    ? (nodeComponents as Record<string, any>)[type]
    : FallbackComponent
}
</script>

<template>
  <div :class="containerClass" v-bind="safeAttrs">
    <component
      :is="getNodeComponent(child.type)"
      v-for="(child, index) in node.children"
      :key="`${indexKey || 'vmr-container'}-${index}`"
      :custom-id="props.customId"
      :node="child"
      :index-key="`${indexKey || 'vmr-container'}-${index}`"
    />
  </div>
</template>

<style scoped>
.vmr-container {
  @apply rounded-lg p-4 my-4;
  border: 1px solid hsl(var(--border));
  border-left-width: 4px;
}
</style>
