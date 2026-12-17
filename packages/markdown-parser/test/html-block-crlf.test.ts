import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

// Found by comparing LF and CRLF parses of the same text: with CRLF the
// html_block was cut at its closing tag and the lines after it (which
// CommonMark keeps inside the type 6 block until a blank line) disappeared.
const cases = [
  '<div>x</div>\nmore text\n',
  '<div>\nx\n</div>\n2. second\n',
  '<div>\n<b>x</b>\n</div>\n- y\n\nz',
]

describe('html block with CRLF line endings', () => {
  for (const lf of cases) {
    for (const final of [true, false]) {
      it(`keeps the lines after the closing tag (final=${final}): ${JSON.stringify(lf)}`, () => {
        const md = getMarkdown('html-block-crlf')
        const crlf = lf.replace(/\n/g, '\r\n')
        const expected = parseMarkdownToStructure(lf, md, { final })
        const actual = parseMarkdownToStructure(crlf, md, { final })

        expect(actual.map(n => n.type)).toEqual(expected.map(n => n.type))
        expect(actual.map(n => String(n.raw).replace(/\r\n/g, '\n')))
          .toEqual(expected.map(n => String(n.raw)))
      })
    }
  }

  it('reports the same source map as the LF parse', () => {
    const md = getMarkdown('html-block-crlf-map')
    const lf = '<div>x</div>\nmore text\n'
    const [expected] = parseMarkdownToStructure(lf, md, { final: true, includeSourceMap: true })
    const [actual] = parseMarkdownToStructure(lf.replace(/\n/g, '\r\n'), md, { final: true, includeSourceMap: true })
    expect(expected.sourceMap).toBeDefined()
    expect(actual.sourceMap).toEqual(expected.sourceMap)
  })
})
