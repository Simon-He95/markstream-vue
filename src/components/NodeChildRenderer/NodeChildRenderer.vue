<script setup lang="ts">
import type { HtmlPolicy } from 'stream-markdown-parser'
import type { Component } from 'vue'
import type { NodeRendererProps } from '../../types/node-renderer-props'
import { inject } from 'vue'
import { getCustomNodeAttrs } from '../../utils/htmlRenderer'
import {
  isReservedNodeComponentKey,
  MARKSTREAM_CUSTOM_COMPONENTS_KEY,
  mergeCustomNodeComponents,
} from '../../utils/nodeComponents'
import { StructuredNodeRenderer } from '../NodeRenderer/structuredAsyncComponent'

interface NodeChild {
  type: string
  raw?: string
  [key: string]: unknown
}

const props = withDefaults(defineProps<{
  node: NodeChild
  components: Record<string, Component | undefined>
  customId?: string
  indexKey?: number | string
  fallbackToText?: boolean
}>(), {
  fallbackToText: false,
})

// Grab raw injections unconditionally in setup with 0 `computed()` allocations.
// Reserved built-in types (text, strong, emphasis, inline_code, link, ...) skip
// reading reactive override/policy refs on render, while dynamic checks preserve
// reactivity when an index-keyed child transitions from `text` to a custom tag.
const appScopedOverrides = inject(MARKSTREAM_CUSTOM_COMPONENTS_KEY, undefined)
const inheritedHtmlPolicy = inject<{ value?: HtmlPolicy } | undefined>('markstreamHtmlPolicy', undefined)
const inheritedNestedRendererProps = inject<{ value?: Partial<NodeRendererProps> } | undefined>('markstreamNestedRendererProps', undefined)

function resolveComponent(): Component | undefined {
  return props.components[String(props.node.type)]
}

function rendersCustomNode(): boolean {
  const type = String(props.node.type)
  if (isReservedNodeComponentKey(type))
    return false
  if (!props.components[type])
    return false
  const overrides = mergeCustomNodeComponents(props.customId, appScopedOverrides?.value)
  return Boolean((overrides as any)[type])
}

function getHtmlPolicy(): HtmlPolicy {
  return inheritedHtmlPolicy?.value ?? 'safe'
}

function getNestedRendererProps(): Partial<NodeRendererProps> {
  const inherited = inheritedNestedRendererProps?.value ?? {}
  return {
    ...inherited,
    customId: props.customId ?? inherited.customId,
    htmlPolicy: getHtmlPolicy(),
  }
}

function getCustomAttrs() {
  return getCustomNodeAttrs(props.node as any, getHtmlPolicy())
}

function hasSlotChildren(): boolean {
  const children = (props.node as any).children
  return Array.isArray(children) && children.length > 0
}

function getSlotContent(): string {
  return String((props.node as any).content ?? '')
}

function getFallbackText(): string {
  return String((props.node as any).content ?? props.node.raw ?? '')
}
</script>

<template>
  <component
    :is="resolveComponent()"
    v-if="rendersCustomNode()"
    v-bind="getCustomAttrs()"
    :node="node"
    :loading="(node as any).loading"
    :index-key="indexKey"
    :custom-id="customId"
    :is-dark="getNestedRendererProps().isDark"
    :data-markstream-reference-id="node.type === 'reference' ? String(node.id) : undefined"
  >
    <StructuredNodeRenderer
      v-if="hasSlotChildren()"
      v-bind="getNestedRendererProps()"
      :nodes="(node as any).children"
      :index-key="indexKey"
      :batch-rendering="false"
      :defer-nodes-until-visible="false"
      :render-as-fragment="true"
    />
    <StructuredNodeRenderer
      v-else-if="getSlotContent()"
      v-bind="getNestedRendererProps()"
      :content="getSlotContent()"
      :final="!(node as any).loading"
      :index-key="`${indexKey || 'child'}-content`"
      :smooth-streaming="false"
      :batch-rendering="false"
      :defer-nodes-until-visible="false"
      :render-as-fragment="true"
    />
  </component>
  <component
    :is="resolveComponent()"
    v-else-if="resolveComponent()"
    :node="node"
    :custom-id="customId"
    :index-key="indexKey"
    :data-markstream-reference-id="node.type === 'reference' ? String(node.id) : undefined"
  />
  <span v-else-if="fallbackToText">{{ getFallbackText() }}</span>
</template>
