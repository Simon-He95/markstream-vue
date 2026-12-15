import type { MarkdownToken, ParseOptions, StrongNode } from '../../types'
import type { ParseContext } from '../parse-context'
import type { ParseInlineTokensFn } from './inline-parser-types'
import { ensureParseContext } from '../parse-context'
import { ESCAPED_PUNCTUATION_RE } from './literal-text-helpers'
import { simpleTextNode } from './text-parser'
import { collectDelimitedInlineTokens } from './token-range'

function resolveInnerRaw(raw: string | undefined, strongText: string) {
  if (!raw)
    return undefined

  const rawText = String(raw)
  if (!rawText)
    return undefined

  if (rawText === strongText)
    return rawText

  const decodedRawText = rawText.replace(ESCAPED_PUNCTUATION_RE, '$1')
  if (decodedRawText === strongText)
    return rawText

  return undefined
}

export function parseStrongToken(
  tokens: MarkdownToken[],
  startIndex: number,
  parseInlineTokens: ParseInlineTokensFn,
  raw?: string,
  options?: ParseOptions,
): {
  node: StrongNode
  nextIndex: number
} {
  if (tokens[startIndex + 2]?.type === 'strong_close') {
    const text = simpleTextNode(tokens[startIndex + 1])
    if (text) {
      return {
        node: { type: 'strong', children: [text], raw: `**${text.content}**` },
        nextIndex: startIndex + 3,
      }
    }
  }

  const { content: strongText, innerTokens, nextIndex } = collectDelimitedInlineTokens(
    tokens,
    startIndex,
    'strong_close',
    'strong_open',
  )

  // Parse inner tokens to handle nested elements
  const innerOptions: ParseContext = {
    ...ensureParseContext(options),
    insideStrong: true,
  }
  const children = parseInlineTokens(innerTokens, resolveInnerRaw(raw, strongText), undefined, innerOptions)

  const node: StrongNode = {
    type: 'strong',
    children,
    raw: `**${String(strongText)}**`,
  }

  return { node, nextIndex }
}
