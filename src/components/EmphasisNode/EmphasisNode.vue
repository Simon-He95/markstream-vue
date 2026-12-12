<script setup lang="ts">
import { computed } from 'vue'
import { getMergedNodeComponents, isReservedNodeComponentKey, useCustomNodeComponents } from '../../utils/nodeComponents'
import EmojiNode from '../EmojiNode'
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
import StrongNode from '../StrongNode'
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
    type: 'emphasis'
    children: NodeChild[]
    raw: string
  }
  customId?: string
  indexKey?: number | string
}>()

const overrides = useCustomNodeComponents(() => props.customId)

// Available node components for child rendering; prefer custom overrides
const nodeComponents = computed(() =>
  getMergedNodeComponents('emphasis', () => ({
    text: TextNode,
    inline_code: InlineCodeNode,
    link: LinkNode,
    html_inline: HtmlInlineNode,
    strong: StrongNode,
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
  <em class="emphasis-node">
    <template
      v-for="(child, index) in node.children"
      :key="`${indexKey || 'emphasis'}-${index}`"
    >
      <component
        :is="(nodeComponents as any)[String(child.type)]"
        v-if="isReservedNodeComponentKey(String(child.type)) && (nodeComponents as any)[String(child.type)]"
        :node="child"
        :custom-id="props.customId"
        :index-key="`${indexKey || 'emphasis'}-${index}`"
        :data-markstream-reference-id="child.type === 'reference' ? String((child as any).id) : undefined"
      />
      <NodeChildRenderer
        v-else
        :components="nodeComponents"
        :node="child"
        :custom-id="props.customId"
        :index-key="`${indexKey || 'emphasis'}-${index}`"
      />
    </template>
  </em>
</template>

<style scoped>
.emphasis-node {
  font-style: italic;
}
</style>
