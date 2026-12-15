import type { ParagraphNode, ParsedNode } from 'stream-markdown-parser'

export const extendedTextParagraphs = new WeakSet<object>()

const SIMPLE_PARAGRAPH_RE = /^(?:[a-z0-9\u4E00-\u9FFF]+ |(\*\*?)[a-z0-9\u4E00-\u9FFF]+\1 )*[a-z0-9\u4E00-\u9FFF]+$/i

// A word continuation cannot change the delimiters of completed, space-separated runs.
export function extendParagraph(nodes: ParsedNode[], previous: string, content: string): ParagraphNode | undefined {
  if (nodes.length !== 1 || nodes[0].type !== 'paragraph' || content.length <= previous.length)
    return

  const paragraph = nodes[0] as ParagraphNode
  const tail = paragraph.children[paragraph.children.length - 1]
  const suffix = content.slice(previous.length)
  if (paragraph.raw !== previous || tail?.type !== 'text'
    || tail.raw !== tail.content || !previous.endsWith(tail.raw)
    || !/^ ?[a-z0-9\u4E00-\u9FFF]+(?: [a-z0-9\u4E00-\u9FFF]+)*$/i.test(suffix)
    || (!extendedTextParagraphs.has(paragraph) && !SIMPLE_PARAGRAPH_RE.test(previous))) {
    return
  }

  const children = paragraph.children.slice()
  const text = tail.raw + suffix
  children[children.length - 1] = { ...tail, raw: text, content: text }
  const next = { ...paragraph, raw: content, children }
  extendedTextParagraphs.add(next)
  return next
}
