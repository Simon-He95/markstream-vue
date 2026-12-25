import type { HtmlPolicy, HtmlToken } from 'stream-markdown-parser'
import type { Component } from 'vue'
import type { CustomComponentAttrs } from '../types'
import {
  BLOCKED_HTML_TAGS as BLOCKED_TAGS,
  convertHtmlAttrsToProps,
  convertHtmlPropValue,
  getHtmlTagFromContent,
  hasCompleteHtmlTagContent,
  hasCustomHtmlComponents,
  isCustomHtmlComponentTag,
  isHtmlTagBlocked,
  isHtmlTagHardBlocked,
  sanitizeHtmlAttrs,
  sanitizeImageSrc,
  shouldRenderUnknownHtmlTagAsText,
  stripCustomHtmlWrapper,
  tokenizeHtml,
} from 'stream-markdown-parser'
import { h } from 'vue'

export {
  getHtmlTagFromContent,
  hasCompleteHtmlTagContent,
  isHtmlTagBlocked,
  sanitizeImageSrc,
  shouldRenderUnknownHtmlTagAsText,
  stripCustomHtmlWrapper,
  tokenizeHtml,
}

export type { HtmlPolicy, HtmlToken } from 'stream-markdown-parser'

const SHOULD_LOG = (() => {
  try {
    return Boolean((import.meta as any).env?.DEV)
  }
  catch {}
  return false
})()

function warn(message: string) {
  if (SHOULD_LOG)
    console.warn(message)
}

function logError(message: string, err: unknown) {
  if (SHOULD_LOG)
    console.error(message, err)
}

export function isCustomComponent(
  tagName: string,
  customComponents: Record<string, Component>,
): boolean {
  return isCustomHtmlComponentTag(tagName, customComponents as Record<string, unknown>)
}

export function sanitizeAttrs(attrs: Record<string, string>, policy: HtmlPolicy = 'safe', tagName?: string): Record<string, string> {
  return sanitizeHtmlAttrs(attrs, policy, tagName)
}

export function convertPropValue(value: string, key: string): any {
  return convertHtmlPropValue(value, key)
}

export function convertAttrsToProps(attrs: Record<string, string>): Record<string, any> {
  return convertHtmlAttrsToProps(attrs)
}

type CustomNodeAttrs = CustomComponentAttrs | Array<[string, string | null]> | null | undefined

function toCustomAttrRecord(attrs: CustomNodeAttrs): Record<string, string> | null {
  if (!attrs)
    return null
  const out: Record<string, string> = {}
  const set = (k: unknown, v: unknown) => {
    if (k && v != null)
      out[String(k)] = v === true ? '' : v === false ? 'false' : String(v)
  }
  if (Array.isArray(attrs)) {
    for (const item of attrs) {
      if (Array.isArray(item))
        set(item[0], item[1])
      else if (item && typeof item === 'object' && 'name' in item)
        set((item as { name: unknown }).name, (item as { value?: unknown }).value)
    }
  }
  else {
    for (const [k, v] of Object.entries(attrs))
      set(k, v)
  }
  return out
}

export function getCustomNodeAttrs(
  node: { type?: string, tag?: string, attrs?: CustomNodeAttrs },
  htmlPolicy: HtmlPolicy = 'safe',
): Record<string, any> | undefined {
  const record = toCustomAttrRecord(node.attrs)
  if (!record)
    return undefined
  const props = convertAttrsToProps(sanitizeHtmlAttrs(record, htmlPolicy, String(node.tag || node.type || '').trim()))
  return Object.keys(props).length > 0 ? props : undefined
}

function renderLiteralTagText(tagName: string, attrs?: Record<string, string>, isSelfClosing = false) {
  const pairs = Object.entries(attrs ?? {})
  const serializedAttrs = pairs.length > 0
    ? pairs.map(([name, value]) => value === '' ? ` ${name}` : ` ${name}="${value}"`).join('')
    : ''
  return isSelfClosing
    ? `<${tagName}${serializedAttrs} />`
    : `<${tagName}${serializedAttrs}>`
}

function pushRenderedNode(target: any[], rendered: any) {
  if (Array.isArray(rendered))
    target.push(...rendered)
  else if (rendered != null)
    target.push(rendered)
}

/**
 * Build VNode tree from tokens
 */
export function buildVNodeTree(
  tokens: HtmlToken[],
  customComponents: Record<string, Component>,
  htmlPolicy: HtmlPolicy = 'safe',
): any[] {
  let autoKeySeed = 0
  const stack: Array<{ tagName: string, children: any[], attrs?: Record<string, string>, autoKey: string }> = []
  const rootNodes: any[] = []

  for (const token of tokens) {
    if (token.type === 'text') {
      const target = stack.length > 0 ? stack[stack.length - 1].children : rootNodes
      target.push(token.content!)
    }
    else if (token.type === 'self_closing') {
      const vnode = createVNode(token.tagName!, token.attrs || {}, [], customComponents, `ms-html-${autoKeySeed++}`, htmlPolicy, true)
      const target = stack.length > 0 ? stack[stack.length - 1].children : rootNodes
      pushRenderedNode(target, vnode)
    }
    else if (token.type === 'tag_open') {
      // Assign an auto-key at open time so outer node keys stay stable while
      // streaming content grows (otherwise keys shift based on close order).
      stack.push({
        tagName: token.tagName!,
        children: [],
        attrs: token.attrs,
        autoKey: `ms-html-${autoKeySeed++}`,
      })
    }
    else if (token.type === 'tag_close') {
      const closingTag = token.tagName!.toLowerCase()

      // Find matching opening tag (handle nested same tags)
      let matchedIndex = -1
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tagName.toLowerCase() === closingTag) {
          matchedIndex = i
          break
        }
      }

      if (matchedIndex !== -1) {
        // Pop all tags until the matched one (auto-closing intermediate tags)
        while (stack.length > matchedIndex) {
          const opening = stack.pop()!
          const vnode = createVNode(opening.tagName, opening.attrs || {}, opening.children, customComponents, opening.autoKey, htmlPolicy)

          if (stack.length > 0)
            pushRenderedNode(stack[stack.length - 1].children, vnode)
          else
            pushRenderedNode(rootNodes, vnode)

          // Warn if auto-closing tags
          if (opening.tagName.toLowerCase() !== closingTag && stack.length > matchedIndex) {
            warn(`Auto-closing unclosed tag: <${opening.tagName}>`)
          }
        }
      }
      else {
        // No matching opening tag, warn and ignore
        warn(`Ignoring closing tag with no matching opening tag: </${token.tagName}>`)
      }
    }
  }

  // Handle any remaining unclosed tags
  while (stack.length > 0) {
    const unclosed = stack.pop()!
    const vnode = createVNode(unclosed.tagName, unclosed.attrs || {}, unclosed.children, customComponents, unclosed.autoKey, htmlPolicy)
    if (stack.length > 0)
      pushRenderedNode(stack[stack.length - 1].children, vnode)
    else
      pushRenderedNode(rootNodes, vnode)
    warn(`Auto-closing unclosed tag: <${unclosed.tagName}>`)
  }

  return rootNodes
}

/**
 * Create VNode for a tag
 */
function createVNode(
  tagName: string,
  attrs: Record<string, string>,
  children: any[],
  customComponents: Record<string, Component>,
  autoKey: string,
  htmlPolicy: HtmlPolicy,
  isSelfClosing = false,
): any {
  const customComponent = isCustomComponent(tagName, customComponents)
  if (BLOCKED_TAGS.has(tagName.toLowerCase()) || (!customComponent && isHtmlTagHardBlocked(tagName, htmlPolicy)))
    return null

  if (!customComponent && isHtmlTagBlocked(tagName, htmlPolicy)) {
    return isSelfClosing
      ? [renderLiteralTagText(tagName, attrs, true)]
      : [
          renderLiteralTagText(tagName, attrs),
          ...children,
          `</${tagName}>`,
        ]
  }

  const sanitizedAttrs = sanitizeHtmlAttrs(attrs, htmlPolicy, tagName)
  const explicitKey = (sanitizedAttrs as any).key
  const vnodeKey = explicitKey != null && explicitKey !== '' ? explicitKey : autoKey

  if (customComponent) {
    // It's a custom Vue component
    const lowerTag = tagName.toLowerCase()
    const component = (Object.hasOwn(customComponents, tagName) ? customComponents[tagName] : undefined)
      || (Object.hasOwn(customComponents, lowerTag) ? customComponents[lowerTag] : undefined)
    const convertedAttrs = convertAttrsToProps(sanitizedAttrs)
    return h(component as Component, { ...convertedAttrs, key: vnodeKey }, children.length > 0 ? children : undefined)
  }
  else {
    // It's a standard HTML element
    return h(tagName.toLowerCase(), { ...sanitizedAttrs, innerHTML: undefined, key: vnodeKey }, children.length > 0 ? children : undefined)
  }
}

/**
 * Check if HTML content contains custom components
 */
export function hasCustomComponents(
  content: string,
  customComponents: Record<string, Component>,
): boolean {
  return hasCustomHtmlComponents(content, customComponents as Record<string, unknown>)
}

export interface HtmlResolveResult {
  /** Resolution succeeded. */
  ok: boolean
  /** The content contains at least one custom-component tag. */
  hasCustomComponents: boolean
  /** VNode tree built from the tokens; null when no build was needed or parsing failed. */
  nodes: any[] | null
}

/**
 * Single-pass HTML render resolution: tokenizes the content once, checks for
 * custom-component tags, and builds the VNode tree from the same tokens.
 *
 * Previously callers ran `hasCustomComponents` (full tokenize) and then
 * `parseHtmlToVNodes` (second full tokenize) back to back, doubling the parse
 * cost of every HTML node commit. This replaces both with one tokenize.
 */
export function resolveHtmlVNodes(
  content: string,
  customComponents: Record<string, Component>,
  htmlPolicy: HtmlPolicy = 'safe',
  forceBuild = false,
): HtmlResolveResult {
  try {
    if (!forceBuild && Object.keys(customComponents).length === 0)
      return { ok: true, hasCustomComponents: false, nodes: null }

    const tokens = tokenizeHtml(content)
    let hasCustom = false
    for (const token of tokens) {
      if (
        (token.type === 'tag_open' || token.type === 'self_closing')
        && isCustomComponent(token.tagName ?? '', customComponents)
      ) {
        hasCustom = true
        break
      }
    }
    const nodes = forceBuild || hasCustom
      ? buildVNodeTree(tokens, customComponents, htmlPolicy)
      : null
    return { ok: true, hasCustomComponents: hasCustom, nodes }
  }
  catch (error) {
    logError('Failed to parse HTML to VNodes:', error)
    return { ok: false, hasCustomComponents: false, nodes: null }
  }
}

/**
 * Parse HTML content to VNodes
 */
export function parseHtmlToVNodes(
  content: string,
  customComponents: Record<string, Component>,
  htmlPolicy: HtmlPolicy = 'safe',
): any[] | null {
  if (!content)
    return []

  try {
    const tokens = tokenizeHtml(content)
    const nodes = buildVNodeTree(tokens, customComponents, htmlPolicy)
    return nodes
  }
  catch (error) {
    logError('Failed to parse HTML to VNodes:', error)
    return null
  }
}
