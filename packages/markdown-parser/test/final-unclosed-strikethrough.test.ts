import { describe, expect, it } from 'vitest'
import { getMarkdown, parseInlineTokens, parseMarkdownToStructure } from '../src'

describe('strikethrough during streaming and final parsing', () => {
  const options = { streamParse: true, reuseStableTopLevelNodes: true }

  it('keeps the literal opener alongside valid inline formatting', () => {
    const source = 'Replace ~~old~~ with ~~draft for **review**.'
    const nodes = parseMarkdownToStructure(source, getMarkdown('strike-mixed'), { final: true })
    expect(nodes[0]).toMatchObject({
      type: 'paragraph',
      raw: source,
      children: [
        { type: 'text', content: 'Replace ' },
        { type: 'strikethrough', raw: '~~old~~' },
        { type: 'text', content: ' with ~~draft for ' },
        { type: 'strong', raw: '**review**' },
        { type: 'text', content: '.' },
      ],
    })
  })

  it('previews an open span while streaming but restores the marker on completion', () => {
    const md = getMarkdown('strike-stream')
    const source = 'Keep ~~draft'
    parseMarkdownToStructure('Keep ~', md, { ...options, final: false })
    const preview = parseMarkdownToStructure(source, md, { ...options, final: false })
    expect(preview[0]).toMatchObject({
      children: [{ type: 'text' }, { type: 'strikethrough', raw: '~~draft' }],
    })

    const final = parseMarkdownToStructure(source, md, { ...options, final: true })
    expect(final[0]).toMatchObject({
      children: [{ type: 'text', content: source, raw: source }],
    })
    expect(final).toEqual(parseMarkdownToStructure(source, getMarkdown('strike-cold'), { final: true }))
  })

  it.each(['Keep ~~draft ~~later', 'Keep ~~draft ~~', 'Keep ~~ draft~~', 'Keep ~~draft \\~\\~'])('respects literal delimiters in %s', (source) => {
    const md = getMarkdown('strike-literal')
    const nodes = parseMarkdownToStructure(source, md, { final: true })
    expect(nodes[0]).toMatchObject({
      children: [{ type: 'text', content: source.replaceAll('\\~', '~') }],
    })
  })

  it('previews inline tokens even without the optional source', () => {
    const tokens = [{ type: 'text', content: '~~draft' }]
    expect(parseInlineTokens(tokens)).toMatchObject([{ type: 'strikethrough', raw: '~~draft' }])
    expect(parseInlineTokens(tokens, undefined, undefined, { final: true })).toMatchObject(tokens)
  })

  it('keeps the same nested children while the closer arrives', () => {
    const md = getMarkdown('strike-nested')
    for (const suffix of ['', '~', '~~']) {
      const nodes = parseMarkdownToStructure(`~~**bold**${suffix}`, md, { ...options, final: false })
      expect(nodes[0]).toMatchObject({
        children: [{ type: 'strikethrough', children: [{ type: 'strong', raw: '**bold**' }] }],
      })
    }
  })

  it('does not preview escaped markers after a completed span', () => {
    const nodes = parseMarkdownToStructure('~~old~~ and \\~\\~draft', getMarkdown('strike-escaped'), { ...options, final: false })
    expect(nodes[0]).toMatchObject({
      children: [{ type: 'strikethrough' }, { type: 'text', content: ' and ~~draft' }],
    })
  })

  it.each(['draft', '**bold**', 'a **bold** word', 'a [link](https://example.org)', 'a \\~\\~ b', '删除线'])('keeps the preview type through every split of ~~%s~~', (inner) => {
    const md = getMarkdown('strike-split')
    const prefix = 'Keep ~~'
    const source = `${prefix}${inner}~~`
    const firstContent = prefix.length + inner.search(/[^*]/)
    for (let end = 1; end <= source.length; end++) {
      const nodes = parseMarkdownToStructure(source.slice(0, end), md, { ...options, final: false })
      if (end > firstContent) {
        expect(nodes[0]).toMatchObject({
          children: [{ type: 'text', content: 'Keep ' }, { type: 'strikethrough' }],
        })
      }
    }
    const final = parseMarkdownToStructure(source, md, { ...options, final: true })
    expect(final).toEqual(parseMarkdownToStructure(source, getMarkdown('strike-closed'), { final: true }))
    expect(final[0]).toMatchObject({ children: [{ type: 'text' }, { type: 'strikethrough' }] })
  })
})
