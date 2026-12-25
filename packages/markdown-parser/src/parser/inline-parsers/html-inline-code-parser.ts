import type { InlineCodeNode, MarkdownToken, ParsedNode } from '../../types'
import type { ParseInlineTokensFn } from './inline-parser-types'
import { VOID_HTML_TAGS } from '../../htmlTags'
import { parseTagAttrs } from '../../htmlTagUtils'
import { normalizeCustomTag } from '../customHtmlTags'
import { buildAllowedHtmlTagSet } from '../html-tag-sets'

interface TagSetCacheEntry {
  customTagSet: Set<string> | null
  allowedTagSet: Set<string>
}

let emptyTagSets: TagSetCacheEntry | null = null
const TAG_SET_CACHE = new WeakMap<readonly string[], TagSetCacheEntry>()

function getEmptyTagSets() {
  if (!emptyTagSets) {
    emptyTagSets = {
      customTagSet: null,
      allowedTagSet: buildAllowedHtmlTagSet(),
    }
  }
  return emptyTagSets
}

function getTagName(html: string) {
  const match = html.match(/^<\s*(?:\/\s*)?([\w-]+)/)
  return match ? match[1].toLowerCase() : ''
}

function isClosingTag(html: string) {
  return /^<\s*\//.test(html)
}

function isSelfClosing(tag: string, html: string) {
  return /\/\s*>\s*$/.test(html) || VOID_HTML_TAGS.has(tag)
}

function getTagSets(customTags?: readonly string[]) {
  if (!customTags || customTags.length === 0)
    return getEmptyTagSets()
  const cached = TAG_SET_CACHE.get(customTags)
  if (cached)
    return cached
  const normalized = customTags.map(normalizeCustomTag).filter(Boolean)
  if (!normalized.length) {
    const entry = getEmptyTagSets()
    TAG_SET_CACHE.set(customTags, entry)
    return entry
  }
  const entry = {
    customTagSet: new Set(normalized),
    allowedTagSet: buildAllowedHtmlTagSet({ customHtmlTags: customTags }),
  }
  TAG_SET_CACHE.set(customTags, entry)
  return entry
}

function tokenToRaw(token: MarkdownToken) {
  const shape = token as { raw?: string, markup?: string, content?: string }
  const raw = shape.raw ?? shape.content ?? shape.markup ?? ''
  return String(raw ?? '')
}

function getCustomHtmlSourceMeta(token: MarkdownToken) {
  const meta = (token as MarkdownToken & { meta?: Record<string, unknown> | null }).meta
  const raw = meta?.markstreamCustomHtmlRaw
  const inner = meta?.markstreamCustomHtmlInner
  return typeof raw === 'string' && typeof inner === 'string'
    ? { raw, inner }
    : null
}

type AttrTuple = [string, string]

function getAttrValue(attrs: AttrTuple[], name: string): string | undefined {
  const lowerName = name.toLowerCase()
  for (let i = attrs.length - 1; i >= 0; i--) {
    const [key, value] = attrs[i]
    if (String(key).toLowerCase() === lowerName)
      return value
  }
  return undefined
}

function normalizeLinkAttrs(
  attrs: AttrTuple[],
  href: string,
  title: string | null,
): AttrTuple[] {
  const normalized = attrs.slice()

  if (!getAttrValue(normalized, 'href'))
    normalized.push(['href', href])
  if (title != null && !getAttrValue(normalized, 'title'))
    normalized.push(['title', title])

  return normalized
}

function stringifyTokens(tokens: MarkdownToken[]) {
  return tokens.map(tokenToRaw).join('')
}

const NORMALIZED_HTML_SUBTREE = new WeakSet<ParsedNode>()
const INLINE_HTML_CLOSE_MAP_CACHE = new WeakMap<MarkdownToken[], Int32Array>()
const MAX_INLINE_HTML_NESTING = 128
let activeInlineHtmlDepth = 0

function normalizeStandardHtmlChildren(children: ParsedNode[], depth = 0) {
  const normalized: ParsedNode[] = []

  const pushText = (rawText: string) => {
    const text = String(rawText ?? '')
    if (!text)
      return
    const last = normalized[normalized.length - 1] as ParsedNode | undefined
    if (last?.type === 'text') {
      last.content = `${last.content}${text}`
      last.raw = `${last.raw}${text}`
      return
    }
    normalized.push({
      type: 'text',
      content: text,
      raw: text,
    } as ParsedNode)
  }

  for (const child of children) {
    if (!child)
      continue

    if (child.type === 'reference' || child.type === 'footnote_reference') {
      pushText(String(child.raw ?? ''))
      continue
    }

    if (NORMALIZED_HTML_SUBTREE.has(child)) {
      normalized.push(child)
      continue
    }

    if (depth < MAX_INLINE_HTML_NESTING && 'children' in child && Array.isArray(child.children)) {
      const cloned = {
        ...child,
        children: normalizeStandardHtmlChildren(child.children, depth + 1),
      } as ParsedNode
      NORMALIZED_HTML_SUBTREE.add(cloned)
      normalized.push(cloned)
      continue
    }

    normalized.push(child)
  }

  return normalized
}

function getInlineHtmlCloseMap(tokens: MarkdownToken[]): Int32Array {
  const cached = INLINE_HTML_CLOSE_MAP_CACHE.get(tokens)
  if (cached)
    return cached

  const closeMap = new Int32Array(tokens.length).fill(-1)
  const stacks = new Map<string, number[]>()

  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx]
    if (t.type !== 'html_inline')
      continue
    const content = String(t.content ?? '')
    const tTag = getTagName(content)
    if (!tTag)
      continue
    if (isClosingTag(content)) {
      const stack = stacks.get(tTag)
      if (stack && stack.length > 0)
        closeMap[stack.pop()!] = idx
      continue
    }
    if (!isSelfClosing(tTag, content)) {
      let stack = stacks.get(tTag)
      if (!stack) {
        stack = []
        stacks.set(tTag, stack)
      }
      stack.push(idx)
    }
  }

  INLINE_HTML_CLOSE_MAP_CACHE.set(tokens, closeMap)
  return closeMap
}

function findMatchingClosing(tokens: MarkdownToken[], openIndex: number, tag: string) {
  if (!tag || openIndex < 0 || openIndex >= tokens.length)
    return -1
  return getInlineHtmlCloseMap(tokens)[openIndex] ?? -1
}

function collectHtmlFragment(tokens: MarkdownToken[], startIndex: number, tag: string) {
  const openToken = tokens[startIndex]
  const fragmentTokens: MarkdownToken[] = [openToken]
  let innerTokens: MarkdownToken[] = []
  let nextIndex = startIndex + 1
  let closed = false

  const closingIndex = tag ? findMatchingClosing(tokens, startIndex, tag) : -1
  if (closingIndex !== -1) {
    innerTokens = tokens.slice(startIndex + 1, closingIndex)
    fragmentTokens.push(...innerTokens, tokens[closingIndex])
    nextIndex = closingIndex + 1
    closed = true
  }
  else {
    // Streaming mid-state: if no matching closing tag exists yet,
    // treat all following inline tokens as the inner content of this tag.
    innerTokens = tokens.slice(startIndex + 1)
    if (innerTokens.length)
      fragmentTokens.push(...innerTokens)
    nextIndex = tokens.length
  }

  return {
    closed,
    html: stringifyTokens(fragmentTokens),
    innerTokens,
    nextIndex,
  }
}

function parseInnerInlineTokensBounded(
  parseInlineTokens: ParseInlineTokensFn,
  innerTokens: MarkdownToken[],
  raw?: string,
  pPreToken?: MarkdownToken,
  options?: { requireClosingStrong?: boolean, customHtmlTags?: readonly string[] },
): ParsedNode[] {
  if (!innerTokens.length)
    return []
  if (activeInlineHtmlDepth >= MAX_INLINE_HTML_NESTING) {
    const text = stringifyTokens(innerTokens)
    return text ? [{ type: 'text', content: text, raw: text } as ParsedNode] : []
  }
  activeInlineHtmlDepth++
  try {
    return parseInlineTokens(innerTokens, raw, pPreToken, options)
  }
  finally {
    activeInlineHtmlDepth--
  }
}

// Parse inline HTML and return an appropriate ParsedNode depending on tag.
export function parseHtmlInlineCodeToken(
  token: MarkdownToken,
  tokens: MarkdownToken[],
  i: number,
  parseInlineTokens: ParseInlineTokensFn,
  raw?: string,
  pPreToken?: MarkdownToken,
  options?: { requireClosingStrong?: boolean, customHtmlTags?: readonly string[] },
): [ParsedNode, number] {
  const code = String(token.content ?? '')
  const tag = getTagName(code)
  const { customTagSet, allowedTagSet } = getTagSets(options?.customHtmlTags)

  if (!tag) {
    return [
      {
        type: 'inline_code',
        code,
        raw: code,
      } as InlineCodeNode,
      i + 1,
    ]
  }

  const closing = isClosingTag(code)
  const selfClosing = isSelfClosing(tag, code)

  // If it's not a standard HTML tag and not in customHtmlTags, default to
  // rendering it as literal text (方案 A). However, if the tag is already
  // properly closed within the inline token stream, keep it as HTML so
  // HtmlInlineNode can still render custom components via HTML parsing.
  if (!allowedTagSet.has(tag)) {
    if (closing || selfClosing || findMatchingClosing(tokens, i, tag) === -1) {
      const content = tokenToRaw(token)
      return [{ type: 'text', content, raw: content } as ParsedNode, i + 1]
    }
  }

  if (tag === 'br') {
    return [
      {
        type: 'hardbreak',
        raw: code,
      } as ParsedNode,
      i + 1,
    ]
  }

  if (closing) {
    return [
      {
        type: 'html_inline',
        tag,
        content: code,
        children: [],
        raw: code,
        loading: false,
      } as ParsedNode,
      i + 1,
    ]
  }

  if (tag === 'a') {
    const fragment = collectHtmlFragment(tokens, i, tag)
    const attrs = parseTagAttrs(code)
    const innerTokens = fragment.innerTokens
    const href = String(getAttrValue(attrs, 'href') ?? '')
    const titleAttr = getAttrValue(attrs, 'title')
    const title = titleAttr == null ? null : String(titleAttr)
    const normalizedAttrs = normalizeLinkAttrs(attrs, href, title)
    const children = parseInnerInlineTokensBounded(parseInlineTokens, innerTokens, raw, pPreToken, options)
    const normalizedChildren = normalizeStandardHtmlChildren(children)
    const textContent = innerTokens.length ? stringifyTokens(innerTokens) : href || ''

    if (!normalizedChildren.length && textContent) {
      normalizedChildren.push({
        type: 'text',
        content: textContent,
        raw: textContent,
      } as ParsedNode)
    }

    const linkNode = {
      type: 'link',
      href,
      title,
      text: textContent,
      attrs: normalizedAttrs,
      children: normalizedChildren,
      loading: !fragment.closed,
      raw: fragment.html || code,
      markup: 'html',
    } as ParsedNode
    NORMALIZED_HTML_SUBTREE.add(linkNode)
    return [linkNode, fragment.nextIndex]
  }

  if (selfClosing) {
    const nodeType = customTagSet?.has(tag) ? tag : 'html_inline'
    return [
      {
        type: nodeType,
        tag,
        content: code,
        children: [],
        raw: code,
        loading: false,
      } as ParsedNode,
      i + 1,
    ]
  }

  const fragment = collectHtmlFragment(tokens, i, tag)

  if (tag === 'p' || tag === 'div') {
    const children = parseInnerInlineTokensBounded(parseInlineTokens, fragment.innerTokens, raw, pPreToken, options)
    const normalizedChildren = normalizeStandardHtmlChildren(children)
    const paragraphNode = {
      type: 'paragraph',
      children: normalizedChildren,
      raw: fragment.html,
    } as ParsedNode
    NORMALIZED_HTML_SUBTREE.add(paragraphNode)
    return [paragraphNode, fragment.nextIndex]
  }

  let content = fragment.html || code
  let loading = !fragment.closed
  let autoClosed = false
  if (!fragment.closed) {
    const closeTag = `</${tag}>`
    if (!content.toLowerCase().includes(closeTag.toLowerCase()))
      content += closeTag
    autoClosed = true
    // Still mark loading for mid-state, even though we auto-closed for rendering.
    loading = true
  }
  const attrs = []
  // 解析属性
  const attrRegex = /\s([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  let match
  while ((match = attrRegex.exec(code)) !== null) {
    const attrName = match[1]
    const attrValue = match[2] || match[3] || match[4] || ''
    attrs.push([attrName, attrValue])
  }
  if (customTagSet?.has(tag)) {
    const sourceMeta = getCustomHtmlSourceMeta(token)
    const _content = sourceMeta
      ? sourceMeta.inner
      : (fragment.innerTokens.length ? stringifyTokens(fragment.innerTokens) : '')

    const customChildren = parseInnerInlineTokensBounded(parseInlineTokens, fragment.innerTokens, sourceMeta?.inner ?? raw, pPreToken, options)
    return [
      {
        type: tag,
        tag,
        attrs,
        content: _content,
        children: customChildren,
        raw: sourceMeta?.raw ?? content,
        loading: token.loading || loading,
        autoClosed,
      } as ParsedNode,
      fragment.nextIndex,
    ]
  }
  const children = parseInnerInlineTokensBounded(parseInlineTokens, fragment.innerTokens, raw, pPreToken, options)
  const normalizedChildren = normalizeStandardHtmlChildren(children)
  const htmlInlineNode = {
    type: 'html_inline',
    tag,
    attrs,
    content,
    children: normalizedChildren,
    raw: content,
    loading,
    autoClosed,
  } as ParsedNode
  NORMALIZED_HTML_SUBTREE.add(htmlInlineNode)
  return [htmlInlineNode, fragment.nextIndex]
}
