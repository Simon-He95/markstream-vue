import type { LinkNode, MarkdownToken, ParseOptions } from '../../types'
import type { ParseInlineTokensFn } from './inline-parser-types'
import { resolveLinkMarkup } from '../../plugins/linkTokenMetadata'
import { isParseContext } from '../parse-context'
import { cloneTokenWithMutableChildren } from '../token-copy'

type AttrTuple = [string, string]

function toAttrsTuple(attrs: MarkdownToken['attrs']): AttrTuple[] {
  const tuples: AttrTuple[] = []
  if (!Array.isArray(attrs))
    return tuples
  for (const attr of attrs) {
    const key = attr?.[0]
    if (!key)
      continue
    tuples.push([String(key), String(attr?.[1] ?? '')])
  }
  return tuples
}

function getAttrValue(attrs: AttrTuple[], name: string): string | undefined {
  const lowerName = name.toLowerCase()
  for (let i = attrs.length - 1; i >= 0; i--) {
    const [key, value] = attrs[i]
    if (String(key).toLowerCase() === lowerName)
      return value
  }
  return undefined
}

export function parseLinkToken(
  tokens: MarkdownToken[],
  startIndex: number,
  parseInlineTokens: ParseInlineTokensFn,
  options?: ParseOptions,
): {
  node: LinkNode
  nextIndex: number
} {
  const openToken = tokens[startIndex]
  const normalizedAttrs = toAttrsTuple(openToken.attrs)
  const href = String(getAttrValue(normalizedAttrs, 'href') ?? '')
  const _title = getAttrValue(normalizedAttrs, 'title')
  const title = _title == null ? null : String(_title)
  if (!href)
    normalizedAttrs.push(['href', href])
  if (title === '')
    normalizedAttrs.push(['title', title])

  let i = startIndex + 1
  const linkTokens: MarkdownToken[] = []
  let loading = true

  // Collect all tokens between link_open and link_close
  while (i < tokens.length && tokens[i].type !== 'link_close') {
    linkTokens.push(tokens[i])
    i++
  }

  if (tokens[i]?.type === 'link_close') {
    loading = false
  }

  let childTokens = linkTokens
  const lastLinkToken = linkTokens[linkTokens.length - 1]
  if (
    (isParseContext(options) && options.insideStrong)
    && lastLinkToken?.type === 'text'
    && String(lastLinkToken.content ?? '').endsWith('**')
    && !linkTokens.some(token => token.type === 'strong_open')
  ) {
    const originalContent = String(lastLinkToken.content ?? '')
    const originalRaw = String(lastLinkToken.raw ?? originalContent)
    const adjustedLastLinkToken = cloneTokenWithMutableChildren(lastLinkToken)
    adjustedLastLinkToken.content = originalContent.slice(0, -2)
    adjustedLastLinkToken.raw = originalRaw.replace(/\*\*$/, '')
    childTokens = linkTokens.slice()
    childTokens[childTokens.length - 1] = adjustedLastLinkToken
  }

  // The label of an autolink or bare URL is the URL itself, which markdown-it
  // hands over as one literal text token. Re-reading it as inline markdown would
  // drop `*` or backticks from the URL the reader sees.
  const isUrlLabel = (openToken.markup === 'autolink' || openToken.markup === 'linkify')
    && childTokens.length === 1
    && childTokens[0].type === 'text'
  const urlLabel = isUrlLabel ? String(childTokens[0].content ?? '') : ''

  // Parse the collected tokens as inline content
  const children = isUrlLabel
    ? [{ type: 'text' as const, content: urlLabel, raw: urlLabel }]
    : parseInlineTokens(childTokens, undefined, undefined, options)
  const linkText = children
    .map((node) => {
      const nodeAny = node as unknown as { content?: string, raw?: string }
      if ('content' in node)
        return String(nodeAny.content ?? '')
      return String(nodeAny.raw ?? '')
    })
    .join('')

  const node: LinkNode = {
    type: 'link',
    href,
    title,
    text: linkText,
    children,
    raw: String(`[${linkText}](${href}${title ? ` "${title}"` : ''})`),
    loading,
    attrs: normalizedAttrs,
    markup: resolveLinkMarkup(openToken),
  }

  // Skip to after link_close
  const nextIndex = i < tokens.length ? i + 1 : tokens.length

  return { node, nextIndex }
}
