<script setup lang="ts">
import type { HtmlPolicy } from 'stream-markdown-parser'
import type { ComputedRef } from 'vue'
import type { NodeRendererProps } from '../../types/node-renderer-props'
import { getPlainTextContent } from 'markstream-core'
import { computed, getCurrentScope, inject } from 'vue'
import { getCustomNodeAttrs, getHtmlTagFromContent, shouldRenderUnknownHtmlTagAsText } from '../../utils/htmlRenderer'
import { getCachedCustomHtmlTagsSet, getMergedNodeComponents, isReservedNodeComponentKey, useCustomNodeComponents } from '../../utils/nodeComponents'
import CheckboxNode from '../CheckboxNode'
import EmojiNode from '../EmojiNode'
import EmphasisNode from '../EmphasisNode'
import FootnoteAnchorNode from '../FootnoteAnchorNode'
import FootnoteReferenceNode from '../FootnoteReferenceNode'
import HardBreakNode from '../HardBreakNode'
import HighlightNode from '../HighlightNode'
import HtmlBlockNode from '../HtmlBlockNode'
import HtmlInlineNode from '../HtmlInlineNode'
import ImageNode from '../ImageNode'
import InlineCodeNode from '../InlineCodeNode'
import InsertNode from '../InsertNode'
import LinkNode from '../LinkNode'
import { MathInlineNodeAsync } from '../NodeRenderer/asyncComponent'
import { StructuredNodeRenderer } from '../NodeRenderer/structuredAsyncComponent'
import ReferenceNode from '../ReferenceNode'
import StrikethroughNode from '../StrikethroughNode'
import StrongNode from '../StrongNode'
import SubscriptNode from '../SubscriptNode'
import SuperscriptNode from '../SuperscriptNode'
import TextNode from '../TextNode'

// Define the type for the node children
interface NodeChild {
  type: string
  raw: string
  [key: string]: unknown
}

const props = defineProps<{
  node: {
    type: 'paragraph'
    children: NodeChild[]
    raw: string
  }
  customId?: string
  indexKey?: number | string
  customHtmlTags?: readonly string[]
  parseOptions?: NodeRendererProps['parseOptions']
  customMarkdownIt?: NodeRendererProps['customMarkdownIt']
}>()

const overrides = useCustomNodeComponents(() => props.customId)
const inheritedHtmlPolicy = inject<{ value?: HtmlPolicy } | undefined>('markstreamHtmlPolicy', undefined)
const inheritedFade = inject<{ value?: boolean } | undefined>('markstreamFade', undefined)
const inheritedTextFinal = inject<{ value?: boolean } | undefined>('markstreamTextFinal', undefined)
const mountedFinal = inheritedTextFinal?.value === true
const inheritedParseOptions = inject<{ value?: NodeRendererProps['parseOptions'] } | undefined>('markstreamParseOptions', undefined)
const inheritedCustomMarkdownIt = inject<{ value?: NodeRendererProps['customMarkdownIt'] } | undefined>('markstreamCustomMarkdownIt', undefined)
const inheritedNestedRendererProps = inject<{ value?: Partial<NodeRendererProps> } | undefined>('markstreamNestedRendererProps', undefined)
const effectScope = getCurrentScope()

function getResolvedHtmlPolicy(): HtmlPolicy {
  return inheritedHtmlPolicy?.value ?? 'safe'
}

function getResolvedParseOptions() {
  return props.parseOptions ?? inheritedParseOptions?.value
}

function getResolvedCustomMarkdownIt() {
  return props.customMarkdownIt ?? inheritedCustomMarkdownIt?.value
}

function getResolvedCustomHtmlTags() {
  return props.customHtmlTags ?? inheritedNestedRendererProps?.value?.customHtmlTags
}

let nestedRendererPropsRef: ComputedRef<Partial<NodeRendererProps>> | null = null

function getNestedRendererProps(): Partial<NodeRendererProps> {
  if (!nestedRendererPropsRef) {
    const create = () => computed<Partial<NodeRendererProps>>(() => {
      const inherited = inheritedNestedRendererProps?.value ?? {}
      return {
        ...inherited,
        customId: props.customId ?? inherited.customId,
        customHtmlTags: getResolvedCustomHtmlTags(),
        parseOptions: getResolvedParseOptions(),
        customMarkdownIt: getResolvedCustomMarkdownIt(),
        htmlPolicy: getResolvedHtmlPolicy(),
      }
    })
    nestedRendererPropsRef = effectScope ? (effectScope.run(create) ?? create()) : create()
  }
  return nestedRendererPropsRef.value
}

function isWhitespaceText(child: NodeChild) {
  return child.type === 'text' && String((child as any).content ?? '').trim() === ''
}

function getTextContent(child: NodeChild) {
  return String((child as any).content ?? '')
}

function isImageOnlyLink(child: NodeChild) {
  if (child.type !== 'link')
    return false
  const linkChildren = (child as any).children
  if (!Array.isArray(linkChildren) || linkChildren.length === 0)
    return false

  let foundImage = false
  for (let i = 0; i < linkChildren.length; i++) {
    const linkChild = linkChildren[i] as NodeChild
    if (isWhitespaceText(linkChild))
      continue
    if (linkChild.type !== 'image' || foundImage)
      return false
    foundImage = true
  }
  return foundImage
}

const paragraphChildrenState = computed(() => {
  const rawChildren = props.node.children
  let meaningfulCount = 0
  let lastMeaningfulIndex = -1
  let isMediaOnly = true

  for (let i = 0; i < rawChildren.length; i++) {
    const child = rawChildren[i]!
    if (isWhitespaceText(child))
      continue
    meaningfulCount++
    lastMeaningfulIndex = i
    if (child.type !== 'image' && !isImageOnlyLink(child)) {
      isMediaOnly = false
      break
    }
  }

  if (!isMediaOnly || meaningfulCount === 0) {
    return {
      isMediaOnly: false,
      children: rawChildren,
    }
  }

  if (meaningfulCount <= 1) {
    return {
      isMediaOnly: true,
      children: rawChildren,
    }
  }

  const children: NodeChild[] = []
  for (let i = 0; i < rawChildren.length; i++) {
    const child = rawChildren[i]!
    if (!isWhitespaceText(child)) {
      children.push(child)
      continue
    }

    if (children.length === 0 || i >= lastMeaningfulIndex)
      continue

    children.push({
      ...child,
      content: ' ',
      raw: ' ',
    } as NodeChild)
  }

  return {
    isMediaOnly: true,
    children,
  }
})

const plainTextContent = computed(() => {
  if (!((inheritedFade?.value === false || mountedFinal) && !(overrides.value as any).text))
    return null

  return getPlainTextContent(paragraphChildrenState.value.children)
})

function sigPart(value: unknown): string {
  return value == null ? '' : String(value)
}

// Content signature for built-in inline children. The stream parser re-creates
// every inline child object of the tail paragraph on each commit, so unchanged
// built-ins keep their previous `node` prop reference. Custom renderers are not
// memoized because they may consume arbitrary node fields.
function getChildrenRenderSignature(children: unknown, activeOverrides: Record<string, unknown>): string | null {
  if (!Array.isArray(children) || children.length === 0)
    return ''

  let result = ''
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (!child || typeof child !== 'object')
      return null
    const signature = getChildRenderSignature(child as NodeChild, activeOverrides)
    if (signature == null)
      return null
    result = i === 0 ? signature : `${result}\u0002${signature}`
  }
  return result
}

function getChildRenderSignature(child: NodeChild, activeOverrides: Record<string, unknown>): string | null {
  const record = child as Record<string, unknown>
  const type = String(record.type)

  // Custom renderers can consume arbitrary node fields, so their nodes cannot
  // be safely memoized with a fixed built-in signature.
  if (activeOverrides[type])
    return null

  const children = getChildrenRenderSignature(record.children, activeOverrides)
  if (children == null)
    return null

  const prefix = `${type}\u0001${sigPart(record.loading)}\u0001${children}`
  switch (type) {
    case 'text':
      return `${prefix}\u0001${sigPart(record.content)}\u0001${sigPart(record.center)}`
    case 'inline_code':
      return `${prefix}\u0001${sigPart(record.code)}`
    case 'image':
      return `${prefix}\u0001${sigPart(record.src)}\u0001${sigPart(record.alt)}\u0001${sigPart(record.title)}`
    case 'link':
      return `${prefix}\u0001${sigPart(record.href)}\u0001${sigPart(record.title)}\u0001${sigPart(record.text)}\u0001${record.attrs == null ? 'null' : JSON.stringify(record.attrs)}`
    case 'html_inline':
    case 'html_block':
      return `${prefix}\u0001${sigPart(record.tag)}\u0001${sigPart(record.content)}\u0001${sigPart(record.autoClosed)}\u0001${record.attrs == null ? 'null' : JSON.stringify(record.attrs)}`
    case 'emoji':
      return `${prefix}\u0001${sigPart(record.name)}\u0001${sigPart(record.markup)}`
    case 'checkbox':
    case 'checkbox_input':
      return `${prefix}\u0001${sigPart(record.checked)}`
    case 'math_inline':
      return `${prefix}\u0001${sigPart(record.content)}\u0001${sigPart(record.markup)}`
    case 'reference':
    case 'footnote_anchor':
    case 'footnote_reference':
      return `${prefix}\u0001${sigPart(record.id)}`
    case 'hardbreak':
    case 'emphasis':
    case 'strong':
    case 'strikethrough':
    case 'highlight':
    case 'insert':
    case 'subscript':
    case 'superscript':
      return prefix
    default:
      return null
  }
}

interface ProcessedParagraphChild {
  child: NodeChild
  component: any
  isCustomComponent: boolean
  index: number
  key: string
  customAttrs: Record<string, unknown> | undefined
  hasSlotChildren: boolean
  slotContent: string
  referenceId: string | undefined
  originalChild: NodeChild
}

interface CachedProcessedChild {
  child: NodeChild
  sig: string
  entry: ProcessedParagraphChild
  keyPrefix: string | number
  components: unknown
  customTagsSet: Set<string>
  htmlPolicy: HtmlPolicy
}

// Per-render child cache: index → cached entry. The parser hands us a new
// object for every inline child on each streaming commit; handing components
// the previous (content-identical) child object keeps their `node` prop
// reference stable so the child component update is skipped.
const previousChildCache: Array<CachedProcessedChild | undefined> = []

function createParagraphBaseComponents() {
  return {
    inline_code: InlineCodeNode,
    image: ImageNode,
    link: LinkNode,
    hardbreak: HardBreakNode,
    emphasis: EmphasisNode,
    strong: StrongNode,
    strikethrough: StrikethroughNode,
    highlight: HighlightNode,
    insert: InsertNode,
    subscript: SubscriptNode,
    superscript: SuperscriptNode,
    html_inline: HtmlInlineNode,
    html_block: HtmlBlockNode,
    emoji: EmojiNode,
    checkbox: CheckboxNode,
    math_inline: MathInlineNodeAsync,
    checkbox_input: CheckboxNode,
    reference: ReferenceNode,
    footnote_anchor: FootnoteAnchorNode,
    footnote_reference: FootnoteReferenceNode,
    text: TextNode,
  }
}

// Build a processed paragraph child entry directly (handling non-whitelisted
// custom HTML tags without allocating intermediate objects).
function buildProcessedChild(
  stableChild: NodeChild,
  index: number,
  keyPrefix: string | number,
  components: Record<string, any>,
  activeOverrides: Record<string, unknown>,
  customTagsSet: Set<string>,
  htmlPolicy: HtmlPolicy,
): ProcessedParagraphChild {
  let renderedChild = stableChild
  let component: any
  let isCustomComponent = false

  if (stableChild.type === 'html_block' || stableChild.type === 'html_inline') {
    const tag = String((stableChild as any).tag ?? '').trim().toLowerCase()
      || getHtmlTagFromContent((stableChild as any).content)

    if (tag && !customTagsSet.has(tag) && shouldRenderUnknownHtmlTagAsText((stableChild as any).content ?? (stableChild as any).raw, tag)) {
      const rawContent = String((stableChild as any).content ?? (stableChild as any).raw ?? '')
      renderedChild = {
        type: 'text',
        content: rawContent,
        raw: rawContent,
      } as NodeChild
      component = TextNode
    }
    else {
      component = components[stableChild.type]
      isCustomComponent = Boolean(activeOverrides[stableChild.type] && !isReservedNodeComponentKey(String(stableChild.type)))
    }
  }
  else {
    component = components[stableChild.type]
    isCustomComponent = Boolean(activeOverrides[stableChild.type] && !isReservedNodeComponentKey(String(stableChild.type)))
  }

  return {
    child: renderedChild,
    component,
    isCustomComponent,
    index,
    key: `${keyPrefix}-${index}`,
    customAttrs: isCustomComponent
      ? getCustomNodeAttrs(renderedChild as any, htmlPolicy)
      : undefined,
    hasSlotChildren: isCustomComponent
      ? Array.isArray((renderedChild as any).children) && (renderedChild as any).children.length > 0
      : false,
    slotContent: isCustomComponent
      ? String((renderedChild as any).content ?? '')
      : '',
    referenceId: renderedChild.type === 'reference' ? String((renderedChild as any).id) : undefined,
    originalChild: stableChild,
  }
}

interface InitialProcessedRenderSnapshot {
  children: NodeChild[]
  entries: ProcessedParagraphChild[]
  keyPrefix: string | number
  components: Record<string, any>
  activeOverrides: Record<string, unknown>
  customTagsSet: Set<string>
  htmlPolicy: HtmlPolicy
}

let initialRenderSnapshot: InitialProcessedRenderSnapshot | null = null
let hasHydratedChildCache = false

function recordInitialSnapshot(snapshot: InitialProcessedRenderSnapshot) {
  initialRenderSnapshot = snapshot
}

function seedChildCacheFromInitialSnapshot() {
  const snapshot = initialRenderSnapshot
  initialRenderSnapshot = null
  hasHydratedChildCache = true
  if (!snapshot)
    return

  const { children, entries, keyPrefix, components, activeOverrides, customTagsSet, htmlPolicy } = snapshot
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!
    const sig = getChildRenderSignature(child, activeOverrides)
    previousChildCache[i] = sig == null
      ? undefined
      : {
          child,
          sig,
          entry: entries[i]!,
          keyPrefix,
          components,
          customTagsSet,
          htmlPolicy,
        }
  }
}

function trimPreviousChildCache(len: number) {
  if (previousChildCache.length > len)
    previousChildCache.length = len
}

function setPreviousChildCacheEntry(index: number, entry: CachedProcessedChild | undefined) {
  previousChildCache[index] = entry
}

const processedChildren = computed(() => {
  const children = paragraphChildrenState.value.children
  const len = children.length
  const keyPrefix = props.indexKey || 'paragraph'
  const activeOverrides = overrides.value as Record<string, unknown>
  const components = getMergedNodeComponents('paragraph', createParagraphBaseComponents, overrides.value) as Record<string, any>
  const customTagsSet = getCachedCustomHtmlTagsSet(getResolvedCustomHtmlTags())
  const htmlPolicy = getResolvedHtmlPolicy()

  // First-mount fast path: most paragraphs are already complete when mounted
  // and never mutate afterward. Skip signature string generation and cache
  // wrapper allocation on initial mount, lazily seeding `previousChildCache`
  // from this snapshot only if the paragraph re-evaluates on a later update.
  if (!hasHydratedChildCache && !initialRenderSnapshot) {
    const result: ProcessedParagraphChild[] = []
    for (let index = 0; index < len; index++) {
      result.push(buildProcessedChild(
        children[index]!,
        index,
        keyPrefix,
        components,
        activeOverrides,
        customTagsSet,
        htmlPolicy,
      ))
    }
    recordInitialSnapshot({
      children,
      entries: result,
      keyPrefix,
      components,
      activeOverrides,
      customTagsSet,
      htmlPolicy,
    })
    return result
  }

  if (!hasHydratedChildCache)
    seedChildCacheFromInitialSnapshot()

  // Trim stale cache entries when the paragraph shrinks (indexes shift or a
  // paragraph is re-parsed into fewer children).
  trimPreviousChildCache(len)

  const result: ProcessedParagraphChild[] = []
  for (let index = 0; index < len; index++) {
    const child = children[index]!
    const sig = getChildRenderSignature(child, activeOverrides)
    const previous = previousChildCache[index]
    if (
      sig != null
      && previous
      && previous.sig === sig
      && previous.keyPrefix === keyPrefix
      && previous.components === components
      && previous.customTagsSet === customTagsSet
      && previous.htmlPolicy === htmlPolicy
    ) {
      result.push(previous.entry)
      continue
    }

    const stableChild = sig != null && previous?.sig === sig ? previous.child : child
    const entry = buildProcessedChild(
      stableChild,
      index,
      keyPrefix,
      components,
      activeOverrides,
      customTagsSet,
      htmlPolicy,
    )
    setPreviousChildCacheEntry(
      index,
      sig == null
        ? undefined
        : {
            child: stableChild,
            sig,
            entry,
            keyPrefix,
            components,
            customTagsSet,
            htmlPolicy,
          },
    )
    result.push(entry)
  }
  return result
})
</script>

<template>
  <p dir="auto" class="paragraph-node">
    <span
      v-if="plainTextContent !== null"
      class="text-node"
      :custom-id="props.customId"
    >{{ plainTextContent }}</span>
    <template
      v-for="item in processedChildren"
      v-else
      :key="item.key"
    >
      <template v-if="paragraphChildrenState.isMediaOnly && isWhitespaceText(item.originalChild)">
        {{ getTextContent(item.originalChild) }}
      </template>
      <component
        :is="item.component"
        v-else-if="item.isCustomComponent"
        v-bind="item.customAttrs"
        :node="item.child"
        :loading="(item.child as any).loading"
        :index-key="item.key"
        :custom-id="props.customId"
        :custom-html-tags="getResolvedCustomHtmlTags()"
        :is-dark="getNestedRendererProps().isDark"
      >
        <StructuredNodeRenderer
          v-if="item.hasSlotChildren"
          v-bind="getNestedRendererProps()"
          :nodes="(item.child as any).children"
          :index-key="item.key"
          :batch-rendering="false"
          :defer-nodes-until-visible="false"
          :render-as-fragment="true"
        />
        <StructuredNodeRenderer
          v-else-if="item.slotContent"
          v-bind="getNestedRendererProps()"
          :content="item.slotContent"
          :final="!(item.child as any).loading"
          :index-key="`${item.key}-content`"
          :smooth-streaming="false"
          :batch-rendering="false"
          :defer-nodes-until-visible="false"
          :render-as-fragment="true"
        />
      </component>
      <component
        :is="item.component"
        v-else
        :node="item.child"
        :index-key="item.key"
        :custom-id="props.customId"
        :custom-html-tags="getResolvedCustomHtmlTags()"
        :data-markstream-reference-id="item.referenceId"
      />
    </template>
  </p>
</template>

<style scoped>
.paragraph-node{
  font-size: var(--ms-text-body);
  line-height: var(--ms-leading-body);
  margin: var(--ms-flow-paragraph-y) 0;
}
li .paragraph-node{
  margin: 0;
}
</style>
