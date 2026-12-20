import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

describe('unclosed strikethrough in final parses', () => {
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
    parseMarkdownToStructure('Keep ~', md, { final: false, streamParse: true })
    const preview = parseMarkdownToStructure(source, md, { final: false, streamParse: true })
    expect(preview[0]).toMatchObject({
      children: [{ type: 'text' }, { type: 'strikethrough' }],
    })

    const final = parseMarkdownToStructure(source, md, { final: true, streamParse: true })
    expect(final[0]).toMatchObject({
      children: [{ type: 'text', content: source, raw: source }],
    })
    expect(final).toEqual(parseMarkdownToStructure(source, getMarkdown('strike-cold'), { final: true }))
  })
})
