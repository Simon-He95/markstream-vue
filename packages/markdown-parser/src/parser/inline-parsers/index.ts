import type { MarkdownToken, ParsedNode, ParseOptions, TextNode } from '../../types'
import type { ParseContext } from '../parse-context'
import type { InlineParseState } from './inline-parser-state'
import { resolveLinkMarkup } from '../../plugins/linkTokenMetadata'
import { inferLinkifyDemotionContext } from '../linkifyHeuristics'
import { ensureParseContext } from '../parse-context'
import { cloneTokenWithMutableChildren } from '../token-copy'
import { unwrapFinalLoadingNodes } from './inline-final-cleanup'
import { dispatchInlineToken } from './inline-token-dispatcher'
import { previewStrikethrough } from './strikethrough-parser'
import { simpleTextNode } from './text-parser'

export { isLikelyUrl } from './link-image-recovery'

// Process inline tokens (for text inside paragraphs, headings, etc.)
export function parseInlineTokens(
  tokens: MarkdownToken[],
  raw?: string,
  pPreToken?: MarkdownToken,
  options?: ParseOptions,
): ParsedNode[] {
  const nodes = parseInlineChildren(tokens, raw, pPreToken, options)
  // Only the complete inline run knows which siblings belong to the open span.
  if (!options?.final && (raw == null || raw.includes('~~')))
    previewStrikethrough(nodes, raw)
  return nodes
}

function parseInlineChildren(
  tokens: MarkdownToken[],
  raw?: string,
  pPreToken?: MarkdownToken,
  options?: ParseOptions,
): ParsedNode[] {
  if (!tokens || tokens.length === 0)
    return []

  if (tokens.length === 1) {
    const text = simpleTextNode(tokens[0])
    if (text)
      return [text]
  }

  let parseContext = ensureParseContext(options)
  if (raw?.includes('****')) {
    // Exclude stars inside code and URLs. A run can span paired delimiters
    // and the adjacent text left over after pairing.
    let stars = 0
    for (const token of tokens) {
      if (token.type !== 'text' && token.tag !== 'em' && token.tag !== 'strong') {
        stars = 0
        continue
      }
      const text = (token.type === 'text' ? token.content : token.markup) ?? ''
      for (let i = 0; i < text.length && stars < 4; i++)
        stars = text[i] === '*' ? stars + 1 : 0
      if (stars === 4) {
        parseContext = { ...parseContext, hasAsteriskMask: true }
        break
      }
    }
  }
  const inheritedContext = parseContext.linkifyDemotionContext
  const inferredContext = inferLinkifyDemotionContext(raw)
  const linkifyDemotionContext = {
    filename: inheritedContext?.filename || inferredContext.filename,
    explicitFilename: inheritedContext?.explicitFilename || inferredContext.explicitFilename,
    marketTicker: inheritedContext?.marketTicker || inferredContext.marketTicker,
  }
  if (linkifyDemotionContext.filename || linkifyDemotionContext.explicitFilename || linkifyDemotionContext.marketTicker) {
    parseContext = {
      ...parseContext,
      linkifyDemotionContext,
    } as ParseContext
  }

  options = parseContext
  // Default to strict matching for strong unless caller explicitly sets false
  const requireClosingStrong = options?.requireClosingStrong
  const originalTokens = tokens
  const state: InlineParseState = {
    currentTextNode: null,
    index: 0,
    options: parseContext,
    parseInlineTokens: parseInlineChildren,
    pPreToken,
    raw,
    requireClosingStrong,
    result: [],
    tokens,
    dispatchToken: token => dispatchInlineToken(state, token),
    ensureWorkingTokens,
    pushParsed,
    pushText,
    pushToken,
    resetCurrentTextNode,
  }

  function ensureWorkingTokens() {
    // Callers replace tokens in the returned array.
    state.asteriskSourceMap = undefined
    if (state.tokens === originalTokens)
      state.tokens = state.tokens.slice()
    return state.tokens
  }

  // Helpers to manage text node merging and pushing parsed nodes
  function resetCurrentTextNode() {
    state.currentTextNode = null
  }

  function pushParsed(node: ParsedNode) {
    // ensure the ongoing text node is closed when pushing non-text nodes
    resetCurrentTextNode()
    state.result.push(node)
  }

  function pushToken(token: MarkdownToken) {
    // push a raw token into result as a ParsedNode (best effort cast)
    resetCurrentTextNode()
    const node = cloneTokenWithMutableChildren(token) as unknown as ParsedNode
    // A folded `link` token keeps its source in the WeakMap, not in `markup`.
    if (node.type === 'link')
      (node as ParsedNode & { markup?: string }).markup = resolveLinkMarkup(token)
    state.result.push(node)
  }

  function pushText(content: string, raw?: string) {
    if (state.currentTextNode) {
      state.currentTextNode.content += content
      state.currentTextNode.raw += raw ?? content
    }
    else {
      state.currentTextNode = {
        type: 'text',
        content: String(content ?? ''),
        raw: String(raw ?? content ?? ''),
      } as TextNode
      state.result.push(state.currentTextNode)
    }
  }

  const maxNesting = parseContext.hasAsteriskMask ? Number(parseContext.markdownIt?.options.maxNesting ?? 100) : Infinity
  while (state.index < state.tokens.length) {
    const token = state.tokens[state.index] as MarkdownToken
    // A single long closing run can pair thousands of openers in the
    // tokenizer's delimiter pass, which runs after its nesting check.
    if (token.level != null && token.level >= maxNesting && token.markup && (token.tag === 'em' || token.tag === 'strong')) {
      pushText(token.markup)
      state.index++
      continue
    }
    dispatchInlineToken(state, token)
  }

  return unwrapFinalLoadingNodes(state.result, parseContext, raw)
}
