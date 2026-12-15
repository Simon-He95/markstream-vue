import type { MarkdownIt } from '../markdown-it-types'
import type { ParsedNode, TextNode } from '../types'
import * as experimental from 'markdown-it-ts/experimental'
import { getParserRuntime } from './runtime'

function text(content: string): TextNode {
  return { type: 'text', content, raw: content, center: false }
}

const builder = {
  text,
  strong: (content: string): ParsedNode => ({ type: 'strong', children: [text(content)], raw: `**${content}**` }),
  emphasis: (content: string): ParsedNode => ({ type: 'emphasis', children: [text(content)], raw: `*${content}*` }),
  code: (code: string): ParsedNode => ({ type: 'inline_code', code, raw: code }),
  paragraph: (raw: string, children: ParsedNode[]): ParsedNode => ({ type: 'paragraph', children, raw }),
  heading: (level: number, raw: string, children: ParsedNode[]): ParsedNode => ({ type: 'heading', level, text: raw, children, raw }),
}

type DirectParser = (source: string, factory: typeof builder) => ParsedNode[] | null
const parseAst = (experimental as typeof experimental & { tryParseStockAst?: DirectParser }).tryParseStockAst
const stockParsers = new WeakMap<MarkdownIt, () => boolean>()

export function registerStockParser(md: MarkdownIt) {
  if (!parseAst)
    return
  // The runtime installs its fragment-reference rule on first use.
  getParserRuntime(md)
  const { parse } = md
  const { maxNesting, typographer } = md.options
  const rulers = [md.core.ruler, md.block.ruler, md.inline.ruler, md.inline.ruler2]
  const versions = rulers.map(ruler => ruler.version)
  stockParsers.set(md, () => md.parse === parse
    && md.options.maxNesting === maxNesting && md.options.typographer === typographer
    && rulers[0] === md.core.ruler && rulers[1] === md.block.ruler
    && rulers[2] === md.inline.ruler && rulers[3] === md.inline.ruler2
    && rulers.every((ruler, i) => ruler.version === versions[i]))
}

export function tryDirectAst(source: string, md: MarkdownIt) {
  // Inline recovery treats a trailing literal `undefined` specially inside emphasis.
  if (parseAst && stockParsers.get(md)?.() && !source.includes('undefined'))
    return parseAst(source, builder)
}
