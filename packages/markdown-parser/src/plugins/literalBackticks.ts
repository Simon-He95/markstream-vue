import type { MarkdownIt, Token } from '../markdown-it-types'
import type { MarkdownToken } from '../types'

interface OpenBacktick {
  /** The text the index belongs to. A token copied for a part of the text keeps the meta. */
  content: string
  /** Index of the first backtick that can open a code span, or -1. */
  index: number
  preview?: string
}

const META_KEY = 'markstreamOpenBacktick'

/**
 * `\`` and `&#96;` are literal, but they look like any other backtick once
 * `text_join` has merged them into the text around them. Keep the index of the
 * first real backtick on the merged token, for the preview of an open code span.
 */
export function applyLiteralBackticks(md: MarkdownIt) {
  md.core.ruler.before('text_join', 'literal_backticks', (state: { tokens?: Token[] }) => {
    for (const { type, children } of state.tokens ?? []) {
      if (type !== 'inline' || !children?.some(isLiteralBacktick))
        continue

      for (let start = 0; start < children.length; start++) {
        let content = ''
        let index = -1
        let preview = ''
        let literalAfterOpener = false
        let hasLiteral = false
        let end = start
        for (; children[end]?.type === 'text' || children[end]?.type === 'text_special'; end++) {
          const token = children[end]
          const literal = isLiteralBacktick(token)
          if (literal) {
            hasLiteral = true
            literalAfterOpener = index !== -1
          }
          if (index !== -1) {
            preview += token.type === 'text_special' ? token.markup : token.content
          }
          else if (!literal && token.content.includes('`')) {
            const offset = token.content.indexOf('`')
            index = content.length + offset
            preview = token.content.slice(offset)
          }
          content += token.content
        }
        if (hasLiteral) {
          const open: OpenBacktick = { content, index }
          if (literalAfterOpener)
            open.preview = preview
          // `text_join` keeps the last token of the run.
          const last = children[end - 1]
          last.meta = { ...last.meta, [META_KEY]: open }
        }
        start = end
      }
    }
  })
}

function isLiteralBacktick(token: Token) {
  return token.type === 'text_special' && token.content === '`'
}

/** The first real backtick of a text token, or undefined when none of its backticks is escaped. */
export function getOpenBacktick(token: MarkdownToken | undefined): OpenBacktick | undefined {
  return token?.meta?.[META_KEY] as OpenBacktick | undefined
}
