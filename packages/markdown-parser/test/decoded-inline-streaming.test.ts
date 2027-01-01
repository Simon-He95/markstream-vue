import { describe, expect, it } from 'vitest'
import { getMarkdown, parseInlineTokens, parseMarkdownToStructure } from '../src'

function createStream() {
  const md = getMarkdown('decoded-inline-streaming')
  return (source: string, final = false) => parseMarkdownToStructure(source, md, {
    streamParse: true,
    reuseStableTopLevelNodes: true,
    final,
  })
}

describe('inline previews after text decoding', () => {
  it.each([
    ['\\#1', '#1'],
    ['C:\\temp \\#1', 'C:\\temp #1'],
    ['--', '–'],
    ['C:\\temp --', 'C:\\temp –'],
    ['C:\\temp AT&amp;T', 'C:\\temp AT&T'],
    ['\\*literal \\#1', '*literal #1'],
    ['&#42;literal AT&amp;T', '*literal AT&T'],
  ])('keeps every letter as emphasis grows after %s', (raw, visible) => {
    const parse = createStream()
    const source = `${raw} *hello*`
    for (let i = 1; i <= source.length; i++) {
      const prefix = source.slice(0, i)
      const nodes = parse(prefix)
      // A bare marker can be hidden, but not the first letter after it.
      if (i <= raw.length + 2)
        continue
      const word = prefix.slice(raw.length + 2, source.length - 1)
      expect(nodes, prefix).toMatchObject([{ children: [
        { type: 'text', content: `${visible} ` },
        { type: 'emphasis', children: [{ type: 'text', content: word }] },
      ] }])
    }
    const closed = parse(source)
    expect(parse(source, true)).toEqual(closed)
    expect(createStream()(`${raw} *hello`, true)).toMatchObject([{ children: [
      { type: 'text', content: `${visible} *hello` },
    ] }])
  })

  it.each([['&#91;', '['], ['&#42;', '*']])('keeps a lone decoded %s visible, unlike a pending delimiter', (raw, content) => {
    expect(createStream()(raw)).toMatchObject([{ children: [{ type: 'text', content }] }])
  })

  it.each(['&#91;', 'C:\\temp \\#1 \\[', 'AT&amp;T \\[', 'C:\\temp &#91;'])('keeps the literal bracket while streaming an image after %s', (raw) => {
    const parse = createStream()
    const source = `${raw}![alt](img)`
    for (let i = raw.length + 2; i <= source.length; i++) {
      const prefix = source.slice(0, i)
      expect(parse(prefix), prefix).toMatchObject([{ children: [
        { type: 'text', content: expect.stringContaining('[') },
        { type: 'image', loading: i < source.length },
      ] }])
    }
  })

  it.each(['\\!', '&#33;'])('does not turn a literal %s into an image as a link grows', (bang) => {
    const parse = createStream()
    const input = `AT&amp;T ${bang}[doc](url)`
    for (let i = input.indexOf('[') + 1; i <= input.length; i++) {
      const prefix = input.slice(0, i)
      const label = prefix.slice(input.indexOf('['))
      expect(parse(prefix), prefix).toMatchObject([{ children: label.includes('](')
        ? [{ type: 'text', content: 'AT&T !' }, { type: 'link', text: 'doc', loading: i < input.length }]
        : [{ type: 'text', content: `AT&T !${label}` }] }])
    }
  })

  it('does not promote decoded brackets to links, even across a long text run', () => {
    const parse = createStream()
    const raw = 'C:\\temp &#91;label](url)'
    for (let i = raw.indexOf(']'); i <= raw.length; i++) {
      const prefix = raw.slice(0, i)
      // The usual pending '(' is hidden for one frame, not the label.
      const visible = prefix.replace('&#91;', '[')
      expect(parse(prefix), prefix).toMatchObject([{ children: [
        { type: 'text', content: visible.endsWith('(') ? visible.slice(0, -1) : visible },
      ] }])
    }
    expect(parse(raw.repeat(256), true)).toMatchObject([{ children: [
      { type: 'text', content: 'C:\\temp [label](url)'.repeat(256) },
    ] }])
  })

  it('preserves escaped stars on manually supplied tokens without tokenizer metadata', () => {
    const tokens = [{ type: 'text', content: '*literal *hello' }]
    expect(parseInlineTokens(tokens, '\\*literal *hello')).toMatchObject([
      { type: 'text', content: '*literal ' },
      { type: 'emphasis', children: [{ type: 'text', content: 'hello' }] },
    ])
  })

  it('keeps a literal star inside an unfinished emphasis span', () => {
    expect(createStream()('AT&amp;T *a\\*b')).toMatchObject([{ children: [
      { type: 'text', content: 'AT&T ' },
      { type: 'emphasis', children: [{ type: 'text', content: 'a*b' }] },
    ] }])
  })

  it('still previews a real link after a literal bracket', () => {
    expect(createStream()('C:\\temp &#91;note] [doc](url')).toMatchObject([{ children: [
      { type: 'text', content: 'C:\\temp [note] ' },
      { type: 'link', text: 'doc', loading: true },
    ] }])
  })
})
