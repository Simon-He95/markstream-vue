import { describe, expect, it, vi } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'
import * as scanner from '../src/parser/html/source-scanner'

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

  it.each([false, true])('keeps split siblings stable with source maps: %s', (includeSourceMap) => {
    const options = { final: false, reuseStableTopLevelNodes: true, includeSourceMap }
    const block = (body: string) => `<details>\n\n${body}\n\n</details>\n`
    const middle = ` ${block('y').replace(/\n/g, '\r\n')}`
    for (const first of [block('x'), '<details />\n', '<details />\r\n']) {
      const md = getMarkdown('details-split-sibling')
      const source = first + middle + block('z')
      const [settled] = parseMarkdownToStructure(first, getMarkdown(), options)
      for (let i = 1; i <= source.length; i++) {
        const prefix = source.slice(0, i)
        const nodes = parseMarkdownToStructure(prefix, md, { ...options, streamParse: true })
        expect(nodes, JSON.stringify(prefix)).toEqual(parseMarkdownToStructure(prefix, getMarkdown(), { ...options, streamParse: false }))
        if (i >= first.length)
          expect(nodes[0], JSON.stringify(prefix)).toEqual(settled)
      }
      expect(parseMarkdownToStructure(source, md, { ...options, final: true })).toMatchObject([
        { raw: first, loading: false },
        { raw: middle, children: [{ raw: 'y' }] },
        { raw: block('z'), children: [{ raw: 'z' }] },
      ])
    }
  })

  it('keeps a self-closing sibling independent after a compact or split close', () => {
    for (const first of ['<details>A</details>\n', '<details>\r\n\r\nA\r\n\r\n</details>\r\n']) {
      for (const includeSourceMap of [false, true]) {
        const md = getMarkdown()
        const second = '  <details title="a>b" />\r\n'
        const third = '<details>\n\nB\n\n</details>\n'
        const source = first + second + third
        const options = { includeSourceMap, streamParse: true, reuseStableTopLevelNodes: true }
        for (let i = first.length + second.length; i <= source.length; i++) {
          const prefix = source.slice(0, i)
          const nodes = parseMarkdownToStructure(prefix, md, { ...options, final: false })
          expect(nodes[0]).toMatchObject({ raw: first, loading: false })
          expect(nodes[1]).toMatchObject({ raw: second, loading: false, children: [] })
          expect(nodes).toEqual(parseMarkdownToStructure(prefix, getMarkdown(), { final: false, includeSourceMap, streamParse: false }))
        }
        expect(parseMarkdownToStructure(source, md, { ...options, final: true })).toMatchObject([
          { raw: first, children: [{ raw: 'A' }] },
          { raw: second, children: [] },
          { raw: third, children: [{ raw: 'B' }] },
        ])
      }
    }
  })

  it('pairs adjacent openers even when markdown-it groups them into one token', () => {
    for (const gap of ['', '\n', '\r\n  ']) {
      for (const open of ['<details>', '<details>\n', '<details>\r\n<summary>S</summary>\r\n']) {
        const source = `${open}<details>\n\nB\n\n</details>${gap}</details>\n`
        const md = getMarkdown()
        for (let i = 1; i <= source.length; i++) {
          const prefix = source.slice(0, i)
          const nodes = parseMarkdownToStructure(prefix, md, { final: false, streamParse: true, reuseStableTopLevelNodes: true })
          expect(nodes).toEqual(parseMarkdownToStructure(prefix, getMarkdown(), { final: false, streamParse: false }))
          expect(nodes.length).toBeLessThanOrEqual(1)
        }
        const nodes = parseMarkdownToStructure(source, md, { final: true, includeSourceMap: true })
        const inner = { tag: 'details', loading: false, children: [{ raw: 'B' }] }
        expect(nodes).toMatchObject([{
          raw: source,
          children: open.includes('summary') ? [{ tag: 'summary' }, inner] : [inner],
        }])
      }
    }
  })

  it('keeps the nested summary and its body together inside a grouped opener', () => {
    for (const gap of ['\n', '\n\n']) {
      const source = ['<details>', '<details title="x">', '<summary>S</summary>', 'B', '</details>', '</details>'].join(gap).replace(/\n/g, '\r\n')
      const md = getMarkdown()
      for (const final of [false, true]) {
        const nodes = parseMarkdownToStructure(source, md, { final, streamParse: true })
        expect(nodes).toMatchObject([{
          raw: source,
          children: [{ tag: 'details', children: [{ tag: 'summary' }, { raw: 'B' }] }],
        }])
      }
    }
  })

  it.each([
    ['<details /><details>\n\nB\n\n</details>\n', [{ raw: '<details />', children: [] }, { tag: 'details', children: [{ raw: 'B' }] }]],
    ['<details>\n\n<details /></details>\n', [{ tag: 'details', children: [{ raw: '<details />', children: [] }] }]],
    ['<details>\n<summary>Use `<details>`</summary>\n\nB\n\n</details>\n\nAfter', [{ tag: 'details', children: [{ tag: 'summary' }, { raw: 'B' }] }, { raw: 'After' }]],
    ['<details>\n<summary>Use `</details>`</summary>\n\nB\n\n</details>\n\nAfter', [{ tag: 'details', children: [{ tag: 'summary' }, { raw: 'B' }] }, { raw: 'After' }]],
    ['<details\n  open />\n**B**\n', [{ tag: 'details', children: [] }, { type: 'paragraph', children: [{ type: 'strong' }] }]],
  ] as const)('respects details boundaries while streaming %j', (input, expected) => {
    for (const source of [input, input.replace(/\n/g, '\r\n')]) {
      const md = getMarkdown()
      const cold = getMarkdown()
      const options = { streamParse: true, reuseStableTopLevelNodes: true, includeSourceMap: true }
      for (let i = 1; i <= source.length; i++) {
        const prefix = source.slice(0, i)
        const nodes = parseMarkdownToStructure(prefix, md, { ...options, final: false })
        expect(nodes, prefix).toEqual(parseMarkdownToStructure(prefix, cold, { ...options, final: false, streamParse: false }))
        if (prefix.includes('<details /><')) {
          const first = source.startsWith('<details />') ? nodes[0] : (nodes[0] as any).children[0]
          expect(first, prefix).toMatchObject({ raw: '<details />', children: [], loading: false })
        }
      }
      expect(parseMarkdownToStructure(source, md, { ...options, final: true })).toMatchObject(expected)
    }
  })

  it.each([
    ['<details><code>`</code></details>', '<details><code>`</code></details>', 'details'],
    ['<details>\n\n```js\nA\n\nB\n```\n</details>', '<details>\n```js\nC\n```\n</details>', 'details'],
    ['<details>\n\n</details>', '<section>B</section>', 'section'],
    ['<details>\n\n</details>', '<article>B</article>', 'article'],
    ['<details>\n\nA\n\n</details>', '<details>B</details>', 'details'],
  ])('keeps a closed block stable while appending a sibling: %j %j', (left, right, tag) => {
    for (const gap of ['', '\n', '\r\n']) {
      const first = left.replace(/\n/g, gap || '\n') + gap
      const second = right.replace(/\n/g, gap || '\n')
      const md = getMarkdown()
      const options = { streamParse: true, reuseStableTopLevelNodes: true, includeSourceMap: true, final: false }
      const snapshot = structuredClone(parseMarkdownToStructure(first, md, options)[0])
      expect(snapshot).toMatchObject({ raw: first, loading: false })
      for (let i = 1; i <= second.length; i++) {
        const prefix = first + second.slice(0, i)
        const nodes = parseMarkdownToStructure(prefix, md, options)
        expect(nodes[0], prefix).toEqual(snapshot)
      }
      const nodes = parseMarkdownToStructure(first + second, md, { ...options, final: true })
      expect(nodes).toMatchObject([{ raw: first, loading: false }, { tag, raw: second, loading: false }])
    }
  })

  it.each(['\n', '\r\n'])('does not treat a triple-backtick code span as a fence with %j', (eol) => {
    const first = ['<details>', '', '```foo```', '', '</details>', ''].join(eol)
    const md = getMarkdown('code-span')
    const options = { streamParse: true, reuseStableTopLevelNodes: true, includeSourceMap: true, final: false }
    const [closed] = parseMarkdownToStructure(first, md, options)
    expect(closed).toMatchObject({
      raw: first,
      loading: false,
      children: [{ type: 'paragraph', children: [{ type: 'inline_code', code: 'foo' }] }],
    })
    const snapshot = structuredClone(closed)
    const tail = `${eol}After`
    for (let i = 1; i <= tail.length; i++) {
      const nodes = parseMarkdownToStructure(first + tail.slice(0, i), md, options)
      expect(nodes[0]).toEqual(snapshot)
    }
    const nodes = parseMarkdownToStructure(first + tail, md, { ...options, final: true })
    expect(nodes).toMatchObject([{ raw: first, loading: false }, { raw: 'After' }])
  })

  it('bounds fragment recursion while preserving the entire deep source', () => {
    const source = `${'<details>'.repeat(128)}\n\nB\n\n${'</details>'.repeat(128)}`
    const nodes = parse(source, true)
    expect(nodes).toMatchObject([{ raw: source, loading: false }])
    let child = nodes[0] as any
    let depth = 0
    while (child?.children?.length) {
      depth++
      child = child.children[0]
    }
    expect(depth).toBeLessThanOrEqual(16)
  })

  it('pairs adjacent closes with the inner and outer details separately', () => {
    for (const gap of ['\n', '\r\n  ', '']) {
      const inner = '<details>\n\nB\n\n</details>'
      const source = `<details>\n\n<details>A</details>\n<details />\n${inner}${gap}</details>\n`
      for (const includeSourceMap of [false, true]) {
        const md = getMarkdown()
        const options = { includeSourceMap, streamParse: true, reuseStableTopLevelNodes: true }
        for (let i = source.indexOf(inner); i <= source.length; i++) {
          const prefix = source.slice(0, i)
          const nodes = parseMarkdownToStructure(prefix, md, { ...options, final: false })
          expect(nodes, JSON.stringify(prefix)).toHaveLength(1)
          if (i >= source.lastIndexOf('</details>')) {
            const raw = `${inner}${gap.replace(/ +$/, '')}`
            expect(nodes[0]).toMatchObject({ children: [{ tag: 'details' }, { tag: 'details' }, { raw }] })
          }
          expect(nodes).toEqual(parseMarkdownToStructure(prefix, getMarkdown(), { final: false, includeSourceMap, streamParse: false }))
        }
        expect(parseMarkdownToStructure(source, md, { ...options, final: true })).toMatchObject([{
          raw: source,
          children: [
            { tag: 'details', children: [{ raw: 'A' }] },
            { tag: 'details', children: [] },
            { tag: 'details', children: [{ raw: 'B' }] },
          ],
        }])
      }
    }
  })

  it.each(['a\r', '<details>A</details>\n\u00A0'])('finds the next opener after %j', (prefix) => {
    const source = `${prefix}<details>\n\nB\n\n</details>\n`
    for (const final of [false, true]) {
      const nodes = parseMarkdownToStructure(source, getMarkdown(), { final })
      expect(nodes).toHaveLength(2)
      expect(nodes[1]).toMatchObject({ tag: 'details', children: [{ raw: 'B' }], loading: false })
    }
  })

  it.each(['\r', '\r\n', '\n'])('keeps line offsets across appends with %j', (eol) => {
    const source = ['a', '<details>', '', 'B', '', '</details>', ''].join(eol)
    for (const includeSourceMap of [false, true]) {
      const md = getMarkdown()
      const options = { includeSourceMap, streamParse: true, reuseStableTopLevelNodes: true }
      for (let i = 1; i <= source.length; i++) {
        const prefix = source.slice(0, i)
        expect(parseMarkdownToStructure(prefix, md, { ...options, final: false }))
          .toEqual(parseMarkdownToStructure(prefix, getMarkdown(), { includeSourceMap, streamParse: false, final: false }))
      }
      const nodes = parseMarkdownToStructure(source, md, { ...options, final: true })
      expect(nodes).toMatchObject([{ raw: 'a' }, { tag: 'details', children: [{ raw: 'B' }] }])
      if (includeSourceMap)
        expect(nodes[1].sourceMap).toEqual({ startLine: 1, endLine: 6 })
    }
  })

  it('keeps HTML tails and Markdown semantics after a self-closing line', () => {
    for (const includeSourceMap of [true, false]) {
      const options = { final: true, includeSourceMap }
      const html = parseMarkdownToStructure('<details />\n<div>B</div>\r\nC', getMarkdown(), options)
      expect(html).toMatchObject([{ raw: '<details />\n' }, { raw: '<div>B</div>\r\nC' }])
      const markdown = parseMarkdownToStructure('<details />\n**bold**\n', getMarkdown(), options)
      expect(markdown).toMatchObject([{ children: [] }, { type: 'paragraph', children: [{ type: 'strong' }] }])
      const nested = parseMarkdownToStructure('<details>\n\n<details />\nbody\n</details>\n', getMarkdown(), options)
      expect(nested).toMatchObject([{ children: [{ tag: 'details', children: [] }, { raw: 'body' }] }])
    }
  })

  it('tokenizes consecutive self-closing lines individually before inline processing', () => {
    const source = '<details />\n'.repeat(128)
    const md = getMarkdown()
    const tokens = md.parse(source, {})
    expect(tokens).toHaveLength(128)
    for (const [i, token] of tokens.entries())
      expect(token.map).toEqual([i, i + 1])
  })

  it('splits text after a self-closing line', () => {
    const nodes = parseMarkdownToStructure('<details />\ntext\n', getMarkdown(), { final: true })
    expect(nodes).toMatchObject([{ raw: '<details />\n', children: [] }, { type: 'paragraph', raw: 'text' }])
  })

  it('preserves Markdown in the same token as a self-closing tag', () => {
    const source = '<details /> **bold**\r\n'
    const nodes = parseMarkdownToStructure(source, getMarkdown(), { final: true })
    expect(nodes).toMatchObject([{
      raw: source,
      content: expect.stringContaining('<strong>bold</strong>'),
      children: [{ type: 'paragraph', children: [{ type: 'strong' }] }],
    }])
  })

  it('keeps summary lookup local to each compact block', () => {
    const source = '<details>\r\nx\r\n</details>\r\n\r\n'.repeat(100)
    const scan = vi.spyOn(scanner, 'findNextHtmlBlockFromSource')
    try {
      expect(parseMarkdownToStructure(source, getMarkdown(), { final: true })).toHaveLength(100)
      // Count the search space, not wall time: every summary miss scans to EOF.
      const searched = scan.mock.calls.reduce((total, [input, tag, start]) =>
        tag === 'summary' ? total + input.length - start : total, 0)
      expect(searched).toBeLessThanOrEqual(source.length)
    }
    finally {
      scan.mockRestore()
    }
  })

  it('does not count a compact nested block as an unmatched opener', () => {
    const outer = '<details>\r\n<summary>Out</summary>\r\n\r\n<details>B</details>\r\n\r\nend\r\n\r\n</details>\r\n'
    const nodes = parseMarkdownToStructure(`${outer}\r\nmore`, getMarkdown(), { final: true })
    expect(nodes).toMatchObject([
      { raw: outer, children: [{ tag: 'summary' }, { tag: 'details', children: [{ raw: 'B' }] }, { raw: 'end' }] },
      { raw: 'more' },
    ])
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
