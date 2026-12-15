import type { MarkdownToken, TextNode } from '../../types'

export function parseTextToken(token: MarkdownToken): TextNode {
  const content = String(token.content ?? '')
  return {
    type: 'text',
    content,
    raw: content,
  }
}

const TEXT_RECOVERY_MARKER_RE = /[!$(*[\\\]_`|~]/

export function simpleTextNode(token: MarkdownToken): TextNode | undefined {
  if (token.type !== 'text')
    return
  const content = token.content
  if (typeof content === 'string' && content && content !== '<' && !content.endsWith('undefined') && !TEXT_RECOVERY_MARKER_RE.test(content))
    return { type: 'text', content, raw: content, center: false }
}
