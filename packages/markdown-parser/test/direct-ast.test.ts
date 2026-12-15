import type { ParseOptions } from '../src'
import * as experimental from 'markdown-it-ts/experimental'
import { describe, expect, it, vi } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

const source = '# Hello **Vue**\n\n你好 *world* and `code`\n\nLast paragraph'

describe('direct AST construction', () => {
  it('matches the token path and still runs the node hook', () => {
    const parserMetrics: NonNullable<ParseOptions['parserMetrics']> = {}
    const postTransformNodes = vi.fn(nodes => nodes)
    const nodes = parseMarkdownToStructure(source, getMarkdown(), { final: true, parserMetrics, postTransformNodes })
    const expected = parseMarkdownToStructure(source, getMarkdown(), { final: true, preTransformTokens: tokens => tokens })
    expect(nodes).toStrictEqual(expected)
    expect(postTransformNodes).toHaveBeenCalledOnce()
    expect(postTransformNodes.mock.calls[0][0]).toBe(nodes)
    if ('tryParseStockAst' in experimental)
      expect(parserMetrics.processTokensInputTokens).toBeUndefined()
    else
      expect(parserMetrics.processTokensInputTokens).toBeGreaterThan(0)
  })

  it('keeps token hooks, direct rule modifications and source maps observable', () => {
    const md = getMarkdown()
    const hook = vi.fn(tokens => tokens)
    parseMarkdownToStructure(source, md, { final: true, postTransformTokens: hook })
    expect(hook).toHaveBeenCalledOnce()
    expect(parseMarkdownToStructure(source, md, { final: true, includeSourceMap: true })[0].sourceMap).toBeDefined()
    const rule = vi.fn()
    md.core.ruler.push('observer', rule)
    parseMarkdownToStructure(source, md, { final: true })
    expect(rule).toHaveBeenCalledOnce()
  })

  it.each(['a\n\nb [link](/a)', '**undefined**', 'a **unfinished', 'x\ny', 'x\n\n- item'])('falls back for %j', (input) => {
    const parserMetrics: NonNullable<ParseOptions['parserMetrics']> = {}
    const nodes = parseMarkdownToStructure(input, getMarkdown(), { final: true, parserMetrics })
    expect(parserMetrics.processTokensInputTokens).toBeGreaterThan(0)
    expect(nodes).toStrictEqual(parseMarkdownToStructure(input, getMarkdown(), { final: true, preTransformTokens: tokens => tokens }))
  })
})
