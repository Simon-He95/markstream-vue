import type { MarkdownToken, ParsedNode, ParseOptions } from '../../types'
import type { ParseInlineTokensFn } from '../inline-parsers/inline-parser-types'
import type { ParseContext } from '../parse-context'
import { buildDetailsChildParseOptions, detailsTokenDepth } from '../html/structure'
import { applyNodeSourceMapRange } from '../node-source-map'
import { isParseContext } from '../parse-context'

const DETAILS_OPEN_RE = /^\s*<details(?=[\s/>])/i
const DETAILS_CLOSE_RE = /^\s*<\/details\b/i
// As for details at the top level: each level starts markdown-it's nesting budget again.
const MAX_FRAGMENT_DEPTH = 16

// A details with blank lines in it is several tokens. Returns the index after its last one, which is
// the end of the parent while the closing tag is missing.
function findHtmlEnd(tokens: MarkdownToken[], index: number) {
  const raw = String(tokens[index].content ?? '')
  let depth = DETAILS_OPEN_RE.test(raw) ? detailsTokenDepth(raw) : 0
  let end = index + 1
  let nesting = 0 // of the token, in the parent
  while (depth > 0 && end < tokens.length) {
    const token = tokens[end]
    nesting += token.nesting ?? 0
    if (nesting < 0)
      break
    if (nesting === 0 && token.type === 'inline') {
      const content = String(token.content ?? '')
      if (DETAILS_OPEN_RE.test(content))
        depth += detailsTokenDepth(content)
      else if (DETAILS_CLOSE_RE.test(content))
        depth--
    }
    end++
  }
  return end
}

// Takes what the parents put before a line off it, `> ` and indentation, up to the given column.
function stripParentPrefix(line: string, width: number, quotes: number) {
  let column = 0
  let index = 0
  while (index < line.length && column < width) {
    const char = line[index]
    if (char === ' ')
      column++
    else if (char === '\t')
      column += 4 - column % 4
    else if (char === '>' && quotes-- > 0)
      column++
    else
      break
    index++
  }
  return line.slice(index)
}

function getColumn(text: string) {
  let column = 0
  for (const char of text)
    column += char === '\t' ? 4 - column % 4 : 1
  return column
}

// The Markdown of the tokens as it would be outside their parents, or null if it can't be told.
function getSourceWithoutParents(tokens: MarkdownToken[], start: number, end: number, context: ParseContext) {
  const offsets = context.sourceLineOffsets
  const firstLine = tokens[start].map?.[0]
  if (!offsets || firstLine == null)
    return null
  let endLine = firstLine
  for (let i = start; i < end; i++)
    endLine = Math.max(endLine, tokens[i].map?.[1] ?? 0)

  const lines = String(context.sourceMarkdown ?? '').slice(offsets[firstLine], offsets[endLine]).split(/\r?\n/)
  const opening = String(tokens[start].content ?? '').split('\n', 1)[0].trimEnd()
  const line = lines[0].trimEnd()
  if (!line.endsWith(opening))
    return null
  const prefix = line.slice(0, line.length - opening.length)
  const width = getColumn(prefix)
  const quotes = prefix.split('>').length - 1
  return [opening, ...lines.slice(1).map(text => stripParentPrefix(text, width, quotes))].join('\n')
}

/**
 * HTML in a list item, quote, container or footnote. The token fixes leave most tags as an `inline`
 * token outside a paragraph, which the document's own pass knows and the parsers of blocks don't.
 * It's parsed by itself, so it becomes the same nodes as at the top level.
 */
export function parseNestedHtml(
  tokens: MarkdownToken[],
  index: number,
  options: ParseOptions | undefined,
  parseInlineTokens: ParseInlineTokensFn,
): [ParsedNode[], number] {
  const token = tokens[index]
  const raw = String(token.content ?? '')
  const context = isParseContext(options) ? options : undefined
  let nodes: ParsedNode[] | undefined
  let end = index + 1
  if (context?.parseFragment && (context.detailsFragmentDepth ?? 0) < MAX_FRAGMENT_DEPTH && /^\s*</.test(raw)) {
    const htmlEnd = findHtmlEnd(tokens, index)
    const source = htmlEnd === end ? raw : getSourceWithoutParents(tokens, index, htmlEnd, context)
    if (source != null) {
      nodes = context.parseFragment(source, buildDetailsChildParseOptions(context, context.final === true))
      end = htmlEnd
    }
  }

  if (!nodes?.length) {
    const children = parseInlineTokens(token.children || [], raw, undefined, options)
    nodes = children.every(node => node.type === 'html_block')
      ? children
      : [{ type: 'paragraph', children, raw }]
  }

  if (options?.includeSourceMap) {
    let endLine = Number(token.map?.[1])
    for (let i = index; i < end; i++)
      endLine = Math.max(endLine, tokens[i].map?.[1] ?? 0)
    for (const node of nodes)
      applyNodeSourceMapRange(node, token, endLine, options)
  }
  return [nodes, end]
}
