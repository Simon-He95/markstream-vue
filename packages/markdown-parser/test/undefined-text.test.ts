import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

describe.each([true, false])('the word "undefined" in source text (final: %s)', (final) => {
  const parse = (source: string) =>
    parseMarkdownToStructure(source, getMarkdown('undefined-text'), { final }) as any[]

  it.each([
    ['**undefined** is not a function', 'strong'],
    ['*undefined* is not a function', 'emphasis'],
    ['~~undefined~~ is not a function', 'strikethrough'],
  ])('keeps it inside %s', (source, type) => {
    expect(parse(source)[0].children).toMatchObject([
      { type, children: [{ type: 'text', content: 'undefined', raw: 'undefined' }] },
      { type: 'text', content: ' is not a function' },
    ])
  })

  it('keeps it at the end of a line that is followed by another line', () => {
    expect(parse('The value is undefined\nso the call throws')[0].children).toMatchObject([
      { type: 'text', content: 'The value is undefined\nso the call throws' },
    ])
    expect(parse('The value is undefined  \nso the call throws')[0].children).toMatchObject([
      { type: 'text', content: 'The value is undefined' },
      { type: 'hardbreak' },
      { type: 'text', content: 'so the call throws' },
    ])
  })
})

it('keeps "undefined" visible when the next line is streamed in', () => {
  const md = getMarkdown('undefined-text-stream')
  const options = { final: false, streamParse: true, reuseStableTopLevelNodes: true }
  const text = (source: string) => (parseMarkdownToStructure(source, md, options)[0] as any).children[0].content

  expect(text('It returns undefined')).toBe('It returns undefined')
  expect(text('It returns undefined\nif')).toBe('It returns undefined\nif')
  expect(text('It returns undefined\nif empty')).toBe('It returns undefined\nif empty')
})
