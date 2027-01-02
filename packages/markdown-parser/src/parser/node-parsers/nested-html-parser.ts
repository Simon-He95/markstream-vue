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

/**
 * Which lines the tokens stand on. Tags on lines next to each other are one token that gets split:
 * the first part has the lines of them all, and the others have none.
 */
function getHtmlRange(tokens: MarkdownToken[], start: number, end: number) {
  // The token that has the lines of the first one.
  let owner = start
  while (owner > 0 && !tokens[owner].map && tokens[owner].type === 'inline')
    owner--
  const ownerMap = tokens[owner].map
  if (!ownerMap)
    return null

  // Parts of another token's lines at the start, and at the end.
  let bodyStart = start
  if (owner !== start) {
    while (bodyStart < end && !tokens[bodyStart].map && tokens[bodyStart].type === 'inline')
      bodyStart++
  }
  let bodyEnd = end
  while (bodyEnd > bodyStart && tokens[bodyEnd - 1].type === 'inline') {
    bodyEnd--
    if (tokens[bodyEnd].map)
      break
  }
  const before = getHtmlLines(tokens.slice(start, bodyStart))
  const after = getHtmlLines(tokens.slice(bodyEnd, end))
  const firstLine = owner === start ? ownerMap[0] : ownerMap[1]
  let lastLine = firstLine
  for (let i = bodyStart; i < bodyEnd; i++)
    lastLine = Math.max(lastLine, tokens[i].map?.[1] ?? 0)
  const afterLine = tokens[bodyEnd]?.map?.[0]
  if (bodyEnd < end && afterLine != null)
    lastLine = afterLine
  return {
    owner,
    before,
    after,
    /** The lines between `before` and `after`. */
    firstLine,
    lastLine,
    startLine: firstLine - before.length,
    endLine: lastLine + after.length,
  }
}

// The Markdown of the tokens as it would be outside their parents, or null if it can't be told.
function getSourceWithoutParents(tokens: MarkdownToken[], range: NonNullable<ReturnType<typeof getHtmlRange>>, context: ParseContext) {
  const offsets = context.sourceLineOffsets
  if (!offsets)
    return null
  const source = String(context.sourceMarkdown ?? '')
  const owner = tokens[range.owner]
  const opening = String(owner.content ?? '').split('\n', 1)[0].trimEnd()
  const line = source.slice(offsets[owner.map![0]], offsets[owner.map![0] + 1]).trimEnd()
  if (!line.endsWith(opening))
    return null
  const prefix = line.slice(0, line.length - opening.length)
  const width = getColumn(prefix)
  const quotes = prefix.split('>').length - 1
  const lines = range.lastLine > range.firstLine
    ? source.slice(offsets[range.firstLine], offsets[range.lastLine]).replace(/\r?\n$/, '').split(/\r?\n/)
    : []
  const body = lines.map((text, i) => i === 0 && range.firstLine === owner.map![0] ? opening : stripParentPrefix(text, width, quotes))
  return [...range.before, ...body, ...range.after].join('\n')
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
    const range = htmlEnd === end ? null : getHtmlRange(tokens, index, htmlEnd)
    const source = htmlEnd === end ? raw : range && getSourceWithoutParents(tokens, range, context)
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
    const range = getHtmlRange(tokens, index, end)
    if (range) {
      const lines = { ...token, map: [range.startLine, range.endLine] } as MarkdownToken
      for (const node of nodes)
        applyNodeSourceMapRange(node, lines, range.endLine, options)
    }
  }
  return [nodes, end]
}
