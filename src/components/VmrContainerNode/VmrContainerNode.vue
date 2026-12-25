<script setup lang="ts">
import type { HtmlPolicy } from 'stream-markdown-parser'
import { sanitizeHtmlAttrs } from 'stream-markdown-parser'
import { computed, inject } from 'vue'
import { useCustomNodeComponents } from '../../utils/nodeComponents'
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
  loading?: boolean
  attrs?: Record<string, string>
  children: { type: string, raw: string }[]
  raw: string
}

const props = defineProps<{ node: VmrContainerNode, indexKey: number | string, isDark?: boolean, typewriter?: boolean, fade?: boolean, customId?: string }>()

const inheritedHtmlPolicy = inject<{ value?: HtmlPolicy } | undefined>('markstreamHtmlPolicy', undefined)
const containerClass = computed(() => `vmr-container vmr-container-${props.node.name}`)
const safeAttrs = computed(() => props.node.attrs
  ? sanitizeHtmlAttrs(props.node.attrs, inheritedHtmlPolicy?.value ?? 'safe', 'div')
  : undefined)
const overrides = useCustomNodeComponents(() => props.customId)

const nodeComponents = computed(() => ({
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
  ...overrides.value,
}))

function getNodeComponent(type: string) {
  const map = nodeComponents.value as Record<string, any>
  return Object.hasOwn(map, type) ? map[type] : FallbackComponent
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
      :typewriter="props.typewriter"
      :fade="props.fade"
      :data-markstream-reference-id="child.type === 'reference' ? String((child as any).id) : undefined"
    />
  </div>
</template>

<style scoped>
.vmr-container {
  @apply rounded-lg p-4 my-4;
  border: 1px solid hsl(var(--ms-border));
  border-left-width: var(--ms-border-width-strong);
}
</style>
