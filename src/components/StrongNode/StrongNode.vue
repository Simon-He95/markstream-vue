<script setup lang="ts">
import { computed } from 'vue'
import { getMergedNodeComponents, isReservedNodeComponentKey, useCustomNodeComponents } from '../../utils/nodeComponents'
import EmojiNode from '../EmojiNode'
import EmphasisNode from '../EmphasisNode'
import FootnoteReferenceNode from '../FootnoteReferenceNode'
import HighlightNode from '../HighlightNode'
import HtmlInlineNode from '../HtmlInlineNode'
import InlineCodeNode from '../InlineCodeNode'
import InsertNode from '../InsertNode'
import LinkNode from '../LinkNode'
import NodeChildRenderer from '../NodeChildRenderer'
import { MathInlineNodeAsync } from '../NodeRenderer/asyncComponent'
import ReferenceNode from '../ReferenceNode'
import StrikethroughNode from '../StrikethroughNode'
import SubscriptNode from '../SubscriptNode'
import SuperscriptNode from '../SuperscriptNode'
import TextNode from '../TextNode'

interface NodeChild {
  type: string
  raw: string
  [key: string]: unknown
}

const props = defineProps<{
  node: {
    type: 'strong'
    children: NodeChild[]
    raw: string
  }
  customId?: string
  indexKey?: number | string
}>()

const overrides = useCustomNodeComponents(() => props.customId)

// Available node components for child rendering; prefer custom overrides
const nodeComponents = computed(() =>
  getMergedNodeComponents('strong', () => ({
    text: TextNode,
    inline_code: InlineCodeNode,
    link: LinkNode,
    html_inline: HtmlInlineNode,
    emphasis: EmphasisNode,
    strikethrough: StrikethroughNode,
    highlight: HighlightNode,
    insert: InsertNode,
    subscript: SubscriptNode,
    superscript: SuperscriptNode,
    emoji: EmojiNode,
    footnote_reference: FootnoteReferenceNode,
    math_inline: MathInlineNodeAsync,
    reference: ReferenceNode,
  }), overrides.value),
)
</script>

<template>
  <strong class="strong-node">
    <template
      v-for="(child, index) in node.children"
      :key="`${indexKey || 'strong'}-${index}`"
    >
      <component
        :is="(nodeComponents as any)[String(child.type)]"
        v-if="isReservedNodeComponentKey(String(child.type)) && (nodeComponents as any)[String(child.type)]"
        :node="child"
        :index-key="`${indexKey || 'strong'}-${index}`"
        :custom-id="props.customId"
        :data-markstream-reference-id="child.type === 'reference' ? String((child as any).id) : undefined"
      />
      <NodeChildRenderer
        v-else
        :components="nodeComponents"
        :node="child"
        :index-key="`${indexKey || 'strong'}-${index}`"
        :custom-id="props.customId"
      />
    </template>
  </strong>
</template>

<style scoped>
.strong-node {
  font-weight: bold;
}
</style>
