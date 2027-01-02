import type { MarkdownIt, Token } from '../markdown-it-types'
import type { MarkdownToken } from '../types'

interface LiteralMarkers {
  /** The text the index belongs to. A token copied for a part of the text keeps the meta. */
  content: string
  /** Same offsets as content, with literal delimiters blanked out for searches. */
  syntax: string
  /** Index of the last asterisk that can be a delimiter, or -1. */
  index: number
}

const META_KEY = 'markstreamOpenAsterisk'

/**
 * Record literal delimiters before text_join loses the distinction between
 * text and text_special. Escapes, entities and typographer replacements can
 * all change offsets, so search the joined text instead of indexing into raw.
 */
export function applyLiteralAsterisks(md: MarkdownIt) {
  md.core.ruler.before('text_join', 'literal_asterisks', (state: { tokens?: Token[] }) => {
    for (const { type, children, content: source } of state.tokens ?? []) {
      if (type !== 'inline' || !children?.length)
        continue
      // Plain escaped punctuation needs no extra strings unless a link or
      // image can form. Entities can themselves decode to a delimiter.
      const checkLinks = source.includes('(') || source.includes('![') || source.includes('!\\[') || source.includes('&')
      if (!children.some(checkLinks ? isLiteralMarker : isLiteralAsterisk))
        continue

      for (let start = 0; start < children.length; start++) {
        let content = ''
        let syntax = ''
        let hasLiteral = false
        let end = start
        for (; children[end]?.type === 'text' || children[end]?.type === 'text_special'; end++) {
          const token = children[end]
          if (isLiteralMarker(token)) {
            syntax += ' '
            hasLiteral = true
          }
          else {
            syntax += token.content
          }
          content += token.content
        }
        if (hasLiteral) {
          // `text_join` keeps the last token of the run.
          const last = children[end - 1]
          const markers: LiteralMarkers = { content, syntax, index: syntax.lastIndexOf('*') }
          last.meta = { ...last.meta, [META_KEY]: markers }
        }
        start = end
      }
    }
  })
}

function isLiteralAsterisk(token: Token) {
  return token.type === 'text_special' && token.content === '*'
}

function isLiteralMarker(token: Token) {
  return token.type === 'text_special' && (token.content === '*' || token.content === '[' || token.content === '!')
}

export function getDelimiterText(token: MarkdownToken | undefined, text: string) {
  const markers = token?.meta?.[META_KEY] as LiteralMarkers | undefined
  if (!markers || markers.content === text)
    return markers?.syntax ?? text
  // Recovery passes both the prefix before an inline span and the remaining suffix.
  if (markers.content.endsWith(text))
    return markers.syntax.slice(markers.content.length - text.length)
  if (markers.content.startsWith(text))
    return markers.syntax.slice(0, text.length)
  return text
}

/** The token's meta for `text.slice(start, end)`, so that a part from the middle keeps its literal delimiters. */
export function sliceDelimiterMeta(token: MarkdownToken, text: string, start: number, end: number) {
  const markers = token.meta?.[META_KEY] as LiteralMarkers | undefined
  if (!markers)
    return token.meta
  const offset = markers.content.endsWith(text)
    ? markers.content.length - text.length
    : markers.content.startsWith(text) ? 0 : -1
  if (offset === -1)
    return token.meta
  const syntax = markers.syntax.slice(offset + start, offset + end)
  const sliced: LiteralMarkers = { content: text.slice(start, end), syntax, index: syntax.lastIndexOf('*') }
  return { ...token.meta, [META_KEY]: sliced }
}

/** Whether `text`, the end of the token's content, has only literal asterisks. */
export function hasOnlyLiteralAsterisks(token: MarkdownToken | undefined, text: string) {
  const open = token?.meta?.[META_KEY] as LiteralMarkers | undefined
  return open !== undefined && open.index < open.content.length - text.length && open.content.endsWith(text)
}
