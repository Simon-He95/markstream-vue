import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'
import { findLineEndingNormalizedEnd } from '../src/parser/html/source-scanner'
import { getParserRuntime } from '../src/parser/runtime'

// Found by comparing LF and CRLF parses of the same text: with CRLF the
// html_block was cut at its closing tag and the lines after it (which
// CommonMark keeps inside the type 6 block until a blank line) disappeared.
const cases = [
  '<div>x</div>\nmore text\n',
  '<div>\nx\n</div>\n2. second\n',
  '<div>\n<b>x</b>\n</div>\n- y\n\nz',
  // The split second block has no source map, so it was re-found by LF text.
  '<summary>S</summary>\n<div>x</div>\nzzz',
  '<summary>S</summary>\n<div>x</div>\nzzz\n\nafter',
  '<summary>S</summary>\n<div>\nx\n</div>\n- y',
  '<summary>S</summary>\n<div>x</div>\nzzz\n<div>y</div>\nwww',
]

describe('html block with CRLF line endings', () => {
  it('only resumes a verified pair of prefixes and releases them with the document', () => {
    const md = getMarkdown('html-block-crlf-cache')
    const runtime = getParserRuntime(md)
    const source = '<div>x</div>\r\na'
    const raw = '<div>x</div>\na'
    parseMarkdownToStructure(source, md, { final: false })
    expect(runtime.normalizedHtmlTail).toEqual({ source, start: 0, raw })
    expect(findLineEndingNormalizedEnd(source, 1, raw, runtime)).toBe(-1)
    expect(findLineEndingNormalizedEnd(source.replace('x', 'y'), 0, raw, runtime)).toBe(-1)
    expect(findLineEndingNormalizedEnd(source, 0, raw.replace('x', 'y'), runtime)).toBe(-1)
    parseMarkdownToStructure('replacement', md, { final: false })
    expect(runtime.normalizedHtmlTail).toBeUndefined()
    parseMarkdownToStructure(source, md, { final: false })
    expect(runtime.normalizedHtmlTail).toBeDefined()
    parseMarkdownToStructure(source, md, { final: true })
    expect(runtime.normalizedHtmlTail).toBeUndefined()
  })

  it('keeps source bytes and the closed state across each append, including a split CRLF', () => {
    const md = getMarkdown('html-block-crlf-append')
    const cold = getMarkdown('html-block-crlf-cold')
    let source = '<div>\r\ntext\r\n'
    for (const chunk of ['', '</div>', '\r', '\n', 'more', '\r', '\n']) {
      source += chunk
      const nodes = parseMarkdownToStructure(source, md, { final: false, streamParse: true, reuseStableTopLevelNodes: true })
      expect(nodes).toEqual(parseMarkdownToStructure(source, cold, { final: false, streamParse: false }))
      expect(nodes[0].raw).toBe(source)
      if (source.includes('</div>'))
        expect(nodes[0]).toMatchObject({ content: source, loading: false })
    }
    expect(parseMarkdownToStructure(source, md, { final: true })[0]).toMatchObject({ raw: source, content: source, loading: false })
  })

  it('keeps an unmapped CRLF sibling stable across streaming appends', () => {
    const md = getMarkdown('html-block-crlf-sibling-stream')
    const prefix = '<summary>S</summary>\r\n'
    const options = { includeSourceMap: true, streamParse: true, reuseStableTopLevelNodes: true }
    let source = ''
    for (const chunk of ['<summary>S</summary>', '\r', '\n<div>x</div>', '\r', '\nzzz', '\r', '\n']) {
      source += chunk
      const streamed = parseMarkdownToStructure(source, md, { ...options, final: false })
      // A reused parser can still resume its HTML tail with streamParse off.
      const cold = getMarkdown('html-block-crlf-sibling-cold')
      expect(streamed).toEqual(parseMarkdownToStructure(source, cold, {
        final: false,
        streamParse: false,
        includeSourceMap: true,
      }))
      if (source.startsWith(prefix)) {
        const raw = source.slice(prefix.length)
        expect(streamed[1]).toMatchObject({ type: 'html_block', raw, content: raw, loading: false })
      }
    }

    const raw = '<div>x</div>\r\nzzz\r\n'
    const finalNodes = parseMarkdownToStructure(source, md, { ...options, final: true })
    expect(finalNodes).toHaveLength(2)
    expect(finalNodes[1]).toMatchObject({
      raw,
      content: raw,
      loading: false,
      sourceMap: { startLine: 1, endLine: 3 },
    })
  })

  it('keeps an unmapped CRLF sibling before a literal LF duplicate', () => {
    const first = '<div>x</div>\r\nzzz\r\n'
    const second = '<div>x</div>\nzzz\n'
    const source = `<summary>S</summary>\r\n${first}\r\n${second}`
    const md = getMarkdown('html-block-crlf-sibling-duplicate')
    for (const final of [false, true]) {
      const nodes = parseMarkdownToStructure(source, md, { final, includeSourceMap: true })
      expect(nodes.slice(1)).toMatchObject([
        { raw: first, sourceMap: { startLine: 1, endLine: 3 } },
        { raw: second, sourceMap: { startLine: 4, endLine: 6 } },
      ])
    }
  })

  it.each(['<!-- <div> -->', '<script>"<div>"</script>'])('ignores a nested opener in %s after the real close', (inner) => {
    const md = getMarkdown('html-block-crlf-close')
    let source = `<div>${inner}</div>`
    for (const chunk of ['', '\r', '\nmore']) {
      source += chunk
      const [node] = parseMarkdownToStructure(source, md, { final: false })
      expect(node).toMatchObject({ raw: source, content: source, loading: false })
    }
    expect(parseMarkdownToStructure(source, md, { final: true })[0]).toMatchObject({ content: source, loading: false })
  })

  it('prefers the mapped CRLF block over a later literal LF duplicate', () => {
    const first = '<div>x</div>\r\na\r\n'
    const second = '<div>x</div>\na\n'
    const last = '<div>y</div>\n'
    const source = `${first}\r\n${second}\n${last}`
    const md = getMarkdown('html-block-crlf-duplicates')
    for (const final of [false, true]) {
      const nodes = parseMarkdownToStructure(source, md, { final, includeSourceMap: true })
      expect(nodes.map(n => n.raw)).toEqual([first, second, last])
      expect(nodes.map(n => n.sourceMap)).toEqual([
        { startLine: 0, endLine: 2 },
        { startLine: 3, endLine: 5 },
        { startLine: 6, endLine: 7 },
      ])
    }
  })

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
