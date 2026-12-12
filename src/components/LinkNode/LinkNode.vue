<script setup lang="ts">
// 定义链接节点
import type { LinkNodeProps } from '../../types/component-props'
import { shouldOpenLinkInNewTab } from 'stream-markdown-parser'
import { computed, getCurrentScope, inject, onBeforeUnmount, useAttrs, watch } from 'vue'
import { hideTooltip, showTooltipForAnchor } from '../../composables/useSingletonTooltip'
import { sanitizeAttrs } from '../../utils/htmlRenderer'
import { getMergedNodeComponents, isReservedNodeComponentKey, useCustomNodeComponents } from '../../utils/nodeComponents'
import EmphasisNode from '../EmphasisNode/EmphasisNode.vue'
import HtmlInlineNode from '../HtmlInlineNode'
import ImageNode from '../ImageNode'
import InlineCodeNode from '../InlineCodeNode'
import NodeChildRenderer from '../NodeChildRenderer'
import { MathInlineNodeAsync } from '../NodeRenderer/asyncComponent'
import StrikethroughNode from '../StrikethroughNode'
import StrongNode from '../StrongNode'
import TextNode from '../TextNode'

// 接收props — 把动画/颜色相关配置暴露为props，并通过CSS变量注入样式
const props = withDefaults(defineProps<LinkNodeProps>(), {
  showTooltip: true,
})
const DEFAULT_LINK_CSS_VARS: Readonly<Record<string, string>> = Object.freeze({
  '--underline-height': '2px',
  '--underline-bottom': '-3px',
  '--underline-opacity': '0.35',
  '--underline-rest-opacity': '0.175',
  '--underline-duration': '1.6s',
  '--underline-timing': 'ease-in-out',
  '--underline-iteration': 'infinite',
})
const EMPTY_ANCHOR_ATTRS: Readonly<Record<string, unknown>> = Object.freeze({})

const inheritedShowTooltips = inject<{ value?: boolean } | undefined>('markstreamShowTooltips', undefined)
const effectScope = getCurrentScope()

function isTooltipEnabled() {
  const inherited = inheritedShowTooltips?.value
  if (typeof inherited === 'boolean')
    return inherited
  return props.showTooltip
}

const cssVars = computed(() => {
  if (
    props.underlineBottom === undefined
    && props.underlineHeight === undefined
    && props.animationOpacity === undefined
    && props.animationDuration === undefined
    && props.animationTiming === undefined
    && props.animationIteration === undefined
    && !props.color
  ) {
    return DEFAULT_LINK_CSS_VARS
  }
  const bottom = props.underlineBottom !== undefined
    ? (typeof props.underlineBottom === 'number' ? `${props.underlineBottom}px` : String(props.underlineBottom))
    : '-3px'
  const activeOpacity = props.animationOpacity ?? 0.35
  const restingOpacity = Math.max(0.12, Math.min(activeOpacity * 0.5, activeOpacity))

  const vars: Record<string, string> = {
    '--underline-height': `${props.underlineHeight ?? 2}px`,
    '--underline-bottom': bottom,
    '--underline-opacity': String(activeOpacity),
    '--underline-rest-opacity': String(restingOpacity),
    '--underline-duration': `${props.animationDuration ?? 1.6}s`,
    '--underline-timing': props.animationTiming ?? 'ease-in-out',
    '--underline-iteration': typeof props.animationIteration === 'number' ? String(props.animationIteration) : (props.animationIteration ?? 'infinite'),
  }
  if (props.color)
    vars['--link-color'] = props.color
  return vars
})

// Available node components for child rendering
const customComponents = useCustomNodeComponents(() => props.customId)

const nodeComponents = computed(() =>
  getMergedNodeComponents('link', () => ({
    text: TextNode,
    strong: StrongNode,
    strikethrough: StrikethroughNode,
    emphasis: EmphasisNode,
    image: ImageNode,
    html_inline: HtmlInlineNode,
    inline_code: InlineCodeNode,
    math_inline: MathInlineNodeAsync,
  }), customComponents.value),
)

// forward any non-prop attributes (e.g. custom-id) to the rendered element
const attrs = useAttrs()

function isReservedAnchorAttrKey(key: string) {
  return key === 'title' || key === 'href' || key === 'target' || key === 'rel'
}

const resolvedLink = computed(() => {
  const rawAttrs = (props.node as any)?.attrs
  let sanitizedNodeAttrs: Record<string, string> | null = null
  if (rawAttrs && typeof rawAttrs === 'object') {
    const normalized: Record<string, string> = {}
    let hasEntries = false
    if (Array.isArray(rawAttrs)) {
      for (let i = 0; i < rawAttrs.length; i++) {
        const attr = rawAttrs[i]
        if (!Array.isArray(attr) || !attr[0])
          continue
        normalized[String(attr[0])] = String(attr[1] ?? '')
        hasEntries = true
      }
    }
    else {
      for (const [key, value] of Object.entries(rawAttrs)) {
        if (!key || value == null || value === false)
          continue
        normalized[key] = value === true ? '' : String(value)
        hasEntries = true
      }
    }
    if (hasEntries)
      sanitizedNodeAttrs = sanitizeAttrs(normalized, 'safe', 'a')
  }

  const href = String(props.node?.href ?? '')
  const safeHref = sanitizeAttrs({ href }, 'safe', 'a').href

  const rawAttrsMap = attrs as Record<string, unknown>
  const rawTarget = sanitizedNodeAttrs && 'target' in sanitizedNodeAttrs
    ? sanitizedNodeAttrs.target
    : rawAttrsMap.target
  let finalTarget: string | undefined
  if (safeHref) {
    const normalizedTarget = typeof rawTarget === 'string' ? rawTarget.trim() : String(rawTarget ?? '').trim()
    finalTarget = normalizedTarget || (shouldOpenLinkInNewTab(safeHref) ? '_blank' : undefined)
  }

  const isBlankTarget = finalTarget != null && finalTarget.toLowerCase() === '_blank'

  let finalRel: string | undefined
  if (safeHref) {
    const rawRel = sanitizedNodeAttrs && 'rel' in sanitizedNodeAttrs
      ? sanitizedNodeAttrs.rel
      : rawAttrsMap.rel
    const relStr = rawRel == null ? '' : (typeof rawRel === 'string' ? rawRel : String(rawRel))
    if (!relStr) {
      finalRel = isBlankTarget ? 'noopener noreferrer' : undefined
    }
    else {
      const filteredTokens = new Set<string>()
      const parts = relStr.split(/\s+/)
      for (let i = 0; i < parts.length; i++) {
        const token = parts[i]
        if (token && token.toLowerCase() !== 'opener')
          filteredTokens.add(token)
      }
      if (isBlankTarget) {
        filteredTokens.add('noopener')
        filteredTokens.add('noreferrer')
      }
      finalRel = filteredTokens.size > 0 ? Array.from(filteredTokens).join(' ') : undefined
    }
  }

  let anchorAttrs: Record<string, unknown> | null = null
  for (const key in rawAttrsMap) {
    if (isReservedAnchorAttrKey(key))
      continue
    if (!anchorAttrs)
      anchorAttrs = {}
    anchorAttrs[key] = rawAttrsMap[key]
  }
  if (sanitizedNodeAttrs) {
    for (const key in sanitizedNodeAttrs) {
      if (isReservedAnchorAttrKey(key))
        continue
      if (!anchorAttrs)
        anchorAttrs = {}
      anchorAttrs[key] = sanitizedNodeAttrs[key]
    }
  }

  const rawTitle = props.node?.title
  const title = typeof rawTitle === 'string' && rawTitle.trim().length > 0
    ? rawTitle
    : String(safeHref ?? '')

  return {
    safeHref,
    finalTarget,
    finalRel,
    anchorAttrs: anchorAttrs ?? EMPTY_ANCHOR_ATTRS,
    title,
  }
})

// Tooltip handlers using singleton tooltip (dismiss watcher registered lazily on first hover)
let dismissTooltip: (() => void) | undefined
let tooltipDismissWatchStop: (() => void) | undefined

function ensureTooltipDismissWatch() {
  if (tooltipDismissWatchStop)
    return
  const attach = () => {
    tooltipDismissWatchStop = watch(
      [() => props.node.loading, isTooltipEnabled],
      ([loading, enabled]) => {
        if (loading || !enabled)
          dismissTooltip?.()
      },
    )
  }
  if (effectScope)
    effectScope.run(attach)
  else
    attach()
}

onBeforeUnmount(() => {
  tooltipDismissWatchStop?.()
  tooltipDismissWatchStop = undefined
  dismissTooltip?.()
})

function onAnchorEnter(e: Event) {
  if (!isTooltipEnabled())
    return
  ensureTooltipDismissWatch()
  const ev = e as MouseEvent
  const origin = ev?.clientX != null && ev?.clientY != null ? { x: ev.clientX, y: ev.clientY } : undefined
  const href = resolvedLink.value.safeHref
  // show the link href in tooltip; fall back to title/text if href missing
  const txt = props.node?.title || (href?.includes('xn--') && props.node?.text?.includes('://') ? props.node.text : href) || ''
  dismissTooltip = showTooltipForAnchor(e.currentTarget as HTMLElement, txt, 'top', false, origin)
}

function onAnchorLeave() {
  if (!isTooltipEnabled())
    return
  hideTooltip()
}
</script>

<template>
  <a
    v-if="!node.loading"
    class="link-node"
    :href="resolvedLink.safeHref"
    :title="isTooltipEnabled() ? '' : resolvedLink.title"
    :aria-label="`Link: ${resolvedLink.title}`"
    :aria-hidden="node.loading ? 'true' : 'false'"
    :target="resolvedLink.finalTarget"
    :rel="resolvedLink.finalRel"
    v-bind="resolvedLink.anchorAttrs"
    :style="cssVars"
    @mouseenter="onAnchorEnter"
    @mouseleave="onAnchorLeave"
  >
    <template
      v-for="(child, index) in node.children"
      :key="`${indexKey || 'emphasis'}-${index}`"
    >
      <component
        :is="(nodeComponents as any)[String(child.type)]"
        v-if="isReservedNodeComponentKey(String(child.type)) && (nodeComponents as any)[String(child.type)]"
        :node="child"
        :custom-id="props.customId"
        :index-key="`${indexKey || 'link-text'}-${index}`"
        :data-markstream-reference-id="child.type === 'reference' ? String((child as any).id) : undefined"
      />
      <NodeChildRenderer
        v-else
        :components="nodeComponents"
        :node="child"
        :custom-id="props.customId"
        :index-key="`${indexKey || 'link-text'}-${index}`"
      />
    </template>
  </a>
  <span v-else class="link-loading inline-flex items-baseline gap-1.5" :aria-hidden="!node.loading ? 'true' : 'false'" v-bind="attrs" :style="cssVars">
    <span class="link-text-wrapper relative inline-flex">
      <span class="leading-[normal] link-text">
        <TextNode
          class="leading-[normal] link-text"
          :node="{ type: 'text', content: String(node.text ?? ''), raw: String(node.text ?? '') }"
          :index-key="`${indexKey || 'link-text'}-loading`"
        />
      </span>
      <span class="link-loading-indicator" aria-hidden="true" />
    </span>
  </span>
</template>

<style scoped>
.link-node {
  color: var(--link-color);
  text-decoration: none;
}

.link-node:hover {
  text-decoration: underline;
  text-underline-offset: .2rem
}
.link-loading .link-text-wrapper {
  position: relative;
}

.link-loading {
  color: var(--link-color);
}

.link-loading .link-text {
  position: relative;
  z-index: 2;
}

.link-loading-indicator {
  position: absolute;
  left: 0;
  right: 0;
  height: var(--underline-height, 2px);
  bottom: var(--underline-bottom, -3px);
  background: currentColor;
  border-radius: 999px;
  opacity: var(--underline-rest-opacity, 0.18);
  animation: underlinePulse var(--underline-duration, 1.6s) var(--underline-timing, ease-in-out) var(--underline-iteration, infinite);
}

@keyframes underlinePulse {
  0%, 100% { opacity: var(--underline-rest-opacity, 0.18); }
  50% { opacity: var(--underline-opacity, 0.35); }
}

@media (prefers-reduced-motion: reduce) {
  .link-loading-indicator {
    animation: none;
    opacity: var(--underline-rest-opacity, 0.18);
  }
}
</style>
