import type {
  MarkdownToken,
  ParsedNode,
  ParseOptions,
  StrikethroughNode,
} from '../../types'
import type { ParseInlineTokensFn } from './inline-parser-types'
import { collectDelimitedInlineTokens } from './token-range'

export function parseStrikethroughToken(
  tokens: MarkdownToken[],
  startIndex: number,
  parseInlineTokens: ParseInlineTokensFn,
  options?: ParseOptions,
): {
  node: StrikethroughNode
  nextIndex: number
} {
  const { content: sText, innerTokens, nextIndex } = collectDelimitedInlineTokens(tokens, startIndex, 's_close')

  // Parse inner tokens to handle nested elements
  const children = parseInlineTokens(innerTokens, undefined, undefined, options)

  const node: StrikethroughNode = {
    type: 'strikethrough',
    children,
    raw: `~~${sText}~~`,
  }

  return { node, nextIndex }
}

// Paired delimiters already have s_open/s_close tokens. Wrap the pending tail
// after parsing so a nested token becoming complete doesn't split the preview.
export function previewStrikethrough(nodes: ParsedNode[], source = '') {
  // Tokenization decodes escaped tildes. Keep their visible offsets but exclude
  // them from delimiter searches, even when several siblings contain escapes.
  const escaped = source.includes('\\~')
  const visible = escaped ? source.replace(/\\~/g, '~') : ''
  const masked = escaped ? source.replace(/\\~/g, ' ') : ''
  let end = visible.length
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]
    if (node.type === 'strikethrough')
      return
    if (node.type !== 'text' || typeof node.content !== 'string')
      continue
    const content = node.content
    const last = i === nodes.length - 1
    // A trailing pair has no body yet. Keep any earlier preview until text arrives.
    const limit = last ? content.length - 3 : content.length
    let start = content.lastIndexOf('~~', limit)
    if (start >= 0 && escaped) {
      const offset = visible.lastIndexOf(content, end - content.length)
      if (offset >= 0) {
        end = offset
        start = masked.slice(offset, offset + content.length).lastIndexOf('~~', limit)
      }
    }
    if (start < 0)
      continue
    const inner = content.slice(start + 2)
    if (content[start - 1] === '~' || /^[~\s]/.test(inner) || (!inner && last))
      return
    const children = nodes.splice(i + 1)
    if (inner)
      children.unshift({ type: 'text', content: inner, raw: inner })
    if (start)
      nodes[i] = { ...node, content: content.slice(0, start), raw: node.raw.slice(0, start) }
    else
      nodes.pop()
    let raw = '~~'
    for (const child of children)
      raw += child.raw ?? ''
    // A split closing marker must not briefly add a text sibling after bold/code.
    const tail = children[children.length - 1]
    if (tail.type === 'text' && typeof tail.content === 'string' && /[^~\s\\]~$/.test(source || raw)) {
      if (tail.content === '~')
        children.pop()
      else if (tail.content.endsWith('~'))
        tail.content = tail.content.slice(0, -1)
    }
    nodes.push({ type: 'strikethrough', children, raw })
    return
  }
}
