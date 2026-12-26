import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

describe('unclosed inline code during streaming and final parsing', () => {
  const streamOptions = { streamParse: true, reuseStableTopLevelNodes: true }

  it('keeps unclosed single and multi-backtick runs literal when final is true', () => {
    const md = getMarkdown('backtick-final')
    expect(parseMarkdownToStructure('Hello `world', md, { final: true })[0]).toMatchObject({
      children: [{ type: 'text', content: 'Hello `world' }],
    })
    expect(parseMarkdownToStructure('Hello ``world **bold**', md, { final: true })[0]).toMatchObject({
      children: [{ type: 'text', content: 'Hello ``world ' }, { type: 'strong', raw: '**bold**' }],
    })
    expect(parseMarkdownToStructure('**bold** `world', md, { final: true })[0]).toMatchObject({
      children: [{ type: 'strong', raw: '**bold**' }, { type: 'text', content: ' `world' }],
    })
    expect(parseMarkdownToStructure('Run `echo $', md, { final: true })[0]).toMatchObject({
      children: [{ type: 'text', content: 'Run `echo $' }],
    })
    expect(parseMarkdownToStructure('5$', md, { final: true })[0]).toMatchObject({
      children: [{ type: 'text', content: '5$' }],
    })
    expect(parseMarkdownToStructure('5$', md, { final: false })[0]).toMatchObject({
      children: [{ type: 'text', content: '5' }],
    })
  })

  it('previews an unclosed single backtick while streaming and restores it on finalization', () => {
    const md = getMarkdown('backtick-stream')
    const source = 'Hello `world\n\nSecond paragraph'
    parseMarkdownToStructure('Hello `world', md, { ...streamOptions, final: false })
    expect(parseMarkdownToStructure(source, md, { ...streamOptions, final: false })[0]).toMatchObject({
      children: [{ type: 'text', content: 'Hello ' }, { type: 'inline_code', code: 'world' }],
    })

    const finalized = parseMarkdownToStructure(source, md, { ...streamOptions, final: true })
    expect(finalized[0]).toMatchObject({
      children: [{ type: 'text', content: 'Hello `world' }],
    })
    expect(finalized).toEqual(parseMarkdownToStructure(source, getMarkdown('backtick-cold'), { final: true }))
  })

  it.each([false, true])('keeps closed code spans unchanged (final: %s)', (final) => {
    const md = getMarkdown(`backtick-closed-${final}`)
    expect(parseMarkdownToStructure('`a` and ``b`c`` and `\\(x\\)`', md, { final })[0]).toMatchObject({
      children: [
        { type: 'inline_code', code: 'a' },
        { type: 'text', content: ' and ' },
        { type: 'inline_code', code: 'b`c' },
        { type: 'text', content: ' and ' },
        { type: 'inline_code', code: '\\(x\\)' },
      ],
    })
  })
})
