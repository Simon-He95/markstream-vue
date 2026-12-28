import type { EmphasisNode, MarkdownToken } from '../../types'
import type { ParseContext } from '../parse-context'
import type { ParseInlineTokensFn } from './inline-parser-types'
import { simpleTextNode } from './text-parser'
import { collectDelimitedInlineTokens } from './token-range'

export function parseEmphasisToken(
  tokens: MarkdownToken[],
  startIndex: number,
  parseInlineTokens: ParseInlineTokensFn,
  options?: ParseContext,
): {
  node: EmphasisNode
  nextIndex: number
} {
  if (tokens[startIndex + 2]?.type === 'em_close') {
    const text = simpleTextNode(tokens[startIndex + 1])
    if (text) {
      return {
        node: { type: 'emphasis', children: [text], raw: `*${text.content}*` },
        nextIndex: startIndex + 3,
      }
    }
  }

  const { content: emText, innerTokens, nextIndex } = collectDelimitedInlineTokens(
    tokens,
    startIndex,
    'em_close',
    options?.hasAsteriskMask ? 'em_open' : undefined,
    true,
  )

  // Parse inner tokens to handle nested elements
  const children = parseInlineTokens(innerTokens, undefined, undefined, options)

  const node: EmphasisNode = {
    type: 'emphasis',
    children,
    raw: `*${emText}*`,
  }

  return { node, nextIndex }
}
