import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

// Found by comparing LF and CRLF parses of the same text: a <details> whose
// opener spans lines (`<details>\n<summary>`) was left as a flat html_block
// with CRLF input, so the summary and body never became child nodes.
const cases = [
  '<details>\n<summary>S</summary>\n\nbody **b**\n\n</details>\n',
  '<details open>\n<summary>S</summary>\nbody\n</details>\n\nafter',
  '<details>\nfoo\n</details>',
  '<details>\n\nfoo\n',
]

function normalize(value: unknown): unknown {
  if (typeof value === 'string')
    return value.replace(/\r\n/g, '\n')
  if (Array.isArray(value))
    return value.map(normalize)
  if (!value || typeof value !== 'object')
    return value
  const copy: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'sourceMap')
      copy[key] = normalize(entry)
  }
  return copy
}

function parse(source: string, final: boolean, streamParse = false, md = getMarkdown('details-crlf')) {
  return normalize(parseMarkdownToStructure(source, md, { final, streamParse }))
}

describe('details block with CRLF line endings', () => {
  it.each([' ', '  ', '   '])('keeps the complete closing markup with %j indentation', (indent) => {
    for (const eol of ['\n', '\r\n']) {
      for (const body of ['foo', '<summary>S</summary>\n\nfoo\n']) {
        const source = `${indent}<details>\n${body}\n</details>\n`.replace(/\n/g, eol)
        for (const final of [false, true]) {
          const nodes = parseMarkdownToStructure(source, getMarkdown(), { final })
          expect(nodes).toHaveLength(1)
          expect(nodes[0]).toMatchObject({ raw: source, loading: false, content: expect.stringContaining(`</details>${eol}`) })
        }
      }
    }
  })

  it.each([
    { gap: '\r\n', eol: '\n' },
    { gap: '', eol: '\r\n' },
  ])('keeps a closed sibling stable through every append: %j', ({ gap, eol }) => {
    const first = '<details>\r\n<summary>S</summary>\r\n\r\none\r\n\r\n</details>\r\n'
    const second = ['<details>', '<summary>S</summary>', '', 'two', '', '</details>', ''].join(eol)
    const md = getMarkdown('details-siblings')
    const options = { streamParse: true, reuseStableTopLevelNodes: true, includeSourceMap: true }
    const [settled] = parseMarkdownToStructure(first, md, { ...options, final: false })
    const snapshot = structuredClone(settled)
    expect(snapshot).toMatchObject({ raw: first, loading: false, sourceMap: { startLine: 0, endLine: 6 } })
    for (let end = 1; end <= second.length; end++) {
      const prefix = second.slice(0, end)
      const nodes = parseMarkdownToStructure(first + gap + prefix, md, { ...options, final: false })
      expect(nodes[0]).toEqual(snapshot)
      if (prefix.endsWith('\r') || prefix.endsWith('\n'))
        expect(nodes[1]).toMatchObject({ raw: prefix, children: expect.any(Array) })
    }
    const final = parseMarkdownToStructure(first + gap + second, md, { ...options, final: true })
    expect(final).toHaveLength(2)
    expect(final[0]).toEqual(snapshot)
    expect(final[1]).toMatchObject({
      raw: second,
      loading: false,
      sourceMap: { startLine: gap ? 7 : 6, endLine: gap ? 13 : 12 },
      children: [{ tag: 'summary' }, { type: 'paragraph', raw: 'two' }],
    })
  })

  it('does not consume the next paragraph after a self-closing opener', () => {
    const source = '<details />\r\n\r\nbody'
    for (const final of [false, true]) {
      const nodes = parseMarkdownToStructure(source, getMarkdown(), { final })
      expect(nodes).toMatchObject([
        { raw: '<details />\r\n', content: '<details />\r\n', loading: false },
        { type: 'paragraph', raw: 'body' },
      ])
    }
  })

  it('does not extend a closing token containing text into the next paragraph', () => {
    const first = '<details>\r\n\r\nbody\r\n\r\n</details>\r\nafter\r\n'
    const nodes = parseMarkdownToStructure(`${first}\r\nMore`, getMarkdown(), { final: true })
    expect(nodes.map(node => node.raw)).toEqual([first, 'More'])
    expect(nodes[0]).toMatchObject({ content: expect.stringContaining('after') })
  })

  it.each(cases)('structures the same as LF input: %j', (lf) => {
    const crlf = lf.replace(/\n/g, '\r\n')
    for (const final of [true, false])
      expect(parse(crlf, final)).toEqual(parse(lf, final))
  })

  it('keeps the summary and body as children of the details node', () => {
    const [node] = parseMarkdownToStructure('<details>\r\n<summary>S</summary>\r\n\r\nbody\r\n\r\n</details>\r\n', getMarkdown('details-crlf-children'), { final: true }) as any[]
    expect(node.tag).toBe('details')
    expect(node.children.map((child: any) => child.type)).toEqual(['html_block', 'paragraph'])
  })

  it('streams a CRLF document in chunks (including a split CRLF) like a cold parse', () => {
    const source = '# T\r\n\r\n<details>\r\n<summary>S</summary>\r\n\r\nbody **b**\r\n\r\n</details>\r\n\r\nafter'
    const md = getMarkdown('details-crlf-stream')
    for (let end = 1; end <= source.length; end += 3) {
      const prefix = source.slice(0, end)
      const final = end >= source.length
      expect(parse(prefix, final, true, md)).toEqual(parse(prefix, final))
    }
    expect(parse(source, true, true, md)).toEqual(parse(source, true))
  })
})
