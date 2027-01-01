import type { MarkdownIt, Token } from '../markdown-it-types'
import type { MarkdownToken } from '../types'

interface OpenAsterisk {
  /** The text the index belongs to. A token copied for a part of the text keeps the meta. */
  content: string
  /** Index of the last asterisk that can be a delimiter, or -1. */
  index: number
}

const META_KEY = 'markstreamOpenAsterisk'

/**
 * `\*` and `&#42;` are literal, but they look like any other asterisk once
 * `text_join` has merged them into the text around them. Keep the index of the
 * last real asterisk on the merged token, so that the fallback for unpaired
 * delimiters does not pair the literal ones behind it.
 */
export function applyLiteralAsterisks(md: MarkdownIt) {
  md.core.ruler.before('text_join', 'literal_asterisks', (state: { tokens?: Token[] }) => {
    for (const { type, children } of state.tokens ?? []) {
      if (type !== 'inline' || !children?.some(isLiteralAsterisk))
        continue

      for (let start = 0; start < children.length; start++) {
        let content = ''
        let index = -1
        let hasLiteral = false
        let end = start
        for (; children[end]?.type === 'text' || children[end]?.type === 'text_special'; end++) {
          const token = children[end]
          if (isLiteralAsterisk(token))
            hasLiteral = true
          else if (token.content.includes('*'))
            index = content.length + token.content.lastIndexOf('*')
          content += token.content
        }
        if (hasLiteral) {
          // `text_join` keeps the last token of the run.
          const last = children[end - 1]
          last.meta = { ...last.meta, [META_KEY]: { content, index } satisfies OpenAsterisk }
        }
        start = end
      }
    }
  })
}

function isLiteralAsterisk(token: Token) {
  return token.type === 'text_special' && token.content === '*'
}

/** Whether `text`, the end of the token's content, has only literal asterisks. */
export function hasOnlyLiteralAsterisks(token: MarkdownToken | undefined, text: string) {
  const open = token?.meta?.[META_KEY] as OpenAsterisk | undefined
  return open !== undefined && open.index < open.content.length - text.length && open.content.endsWith(text)
}
