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

function getHtmlLines(tokens: MarkdownToken[]) {
  return tokens.flatMap(token => String(token.content ?? '').trimEnd().split('\n'))
}

// Which lines the tokens stand on. The last ones can be closing tokens, which have none.
function getHtmlLineRange(tokens: MarkdownToken[], start: number, end: number): [number, number] | null {
  const first = tokens[start].map
  if (!first)
    return null
  let last = end - 1
  while (last > start && !tokens[last].map)
    last--
  return [first[0], Math.max(first[1], tokens[last].map![1])]
}

// The Markdown of the tokens as it would be outside their parents, or null if it can't be told.
function getSourceWithoutParents(tokens: MarkdownToken[], start: number, end: number, context: ParseContext) {
  const range = getHtmlLineRange(tokens, start, end)
  const offsets = context.sourceLineOffsets
  if (!range || !offsets)
    return null
  const source = String(context.sourceMarkdown ?? '')
  const line = source.slice(offsets[range[0]], offsets[range[0] + 1])
  const prefix = line.slice(0, line.indexOf('<'))
  if (!line.includes(String(tokens[start].content ?? '').split('\n', 1)[0].trim()))
    return null

  // Tags can share the first or the last line with others, so what is on those lines comes from the
  // tokens, and the lines in between from the source.
  const sharesLine = (index: number) => {
    const previous = tokens[index - 1].map
    const next = tokens[index].map
    return !!previous && !!next && next[0] < previous[1]
  }
  let bodyStart = start + 1
  while (bodyStart < end && sharesLine(bodyStart))
    bodyStart++
  let bodyEnd = end
  if (bodyEnd > bodyStart && tokens[bodyEnd - 1].type === 'inline' && tokens[bodyEnd - 1].map) {
    bodyEnd--
    while (bodyEnd > bodyStart && sharesLine(bodyEnd))
      bodyEnd--
  }
  const firstLine = tokens[bodyStart - 1].map![1]
  const lastLine = bodyEnd < end ? tokens[bodyEnd].map![0] : range[1]
  const width = getColumn(prefix)
  const quotes = prefix.split('>').length - 1
  const body = lastLine > firstLine
    ? source.slice(offsets[firstLine], offsets[lastLine]).replace(/\r?\n$/, '').split(/\r?\n/)
    : []
  return [
    ...getHtmlLines(tokens.slice(start, bodyStart)),
    ...body.map(text => stripParentPrefix(text, width, quotes)),
    ...getHtmlLines(tokens.slice(bodyEnd, end)),
  ].join('\n')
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
    const map = getHtmlLineRange(tokens, index, end)
    if (map) {
      for (const node of nodes)
        applyNodeSourceMapRange(node, { ...token, map }, map[1], options)
    }
  }
  return [nodes, end]
}
