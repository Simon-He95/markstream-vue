import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

const md = getMarkdown('nested-html-blocks')

const HTML = {
  'a table': '<table>\n<tr>\n<td>x</td>\n</tr>\n</table>',
  'a heading': '<h3 align="center">x</h3>',
  'preformatted text': '<pre>\na\n  b\n</pre>',
  'a section with Markdown': '<section>\n\n**x**\n\n</section>',
  'details': '<details>\n<summary>more</summary>\nx\n</details>',
  'details with Markdown': '<details open>\n<summary>more **now**</summary>\n\nx **y**\n\n- a\n- b\n\n```js\nif (a)\n  b()\n```\n\n</details>',
  'details in details': '<details>\n<summary>1</summary>\n\n<details>\n<summary>2</summary>\n\nx\n\n</details>\n\ny\n\n</details>',
  'two details': '<details>\n<summary>1</summary>\n\nx\n\n</details>\n\n<details>\n<summary>2</summary>\n\ny\n\n</details>',
  'two details without a blank line between them': '<details>\n\nx\n\n</details>\n<details>\n<summary>2</summary>\n\ny\n\n</details>',
  'three details without blank lines between them': '<details>\n\nx\n\n</details>\n<details>\n\ny\n\n</details>\n<details>\n\nz\n\n</details>',
  'details that end right after the ones in them': '<details>\n<details>\n\nx\n\n</details>\n<details>\n\ny\n\n</details>\n</details>\n\nafter',
  'details between paragraphs': 'before\n\n<details>\n<summary>1</summary>\n\n> x\n\n</details>\n\nafter',
  'details without an end': '<details>\n<summary>1</summary>\n\nx\n\n- y',
}

const indent = (text: string, by: string) => text.replace(/\n(?=.)/g, `\n${by}`)
const quote = (text: string) => text.replace(/^(?=.)/gm, '> ').replace(/^$/gm, '>')

const PARENTS: Record<string, [source: (html: string) => string, children: (nodes: any[]) => any[]]> = {
  'a list item': [html => `- ${indent(html, '  ')}`, nodes => nodes[0].items[0].children],
  'the second item of an ordered list': [html => `1. a\n2. ${indent(html, '   ')}`, nodes => nodes[0].items[1].children],
  'a nested list': [html => `- a\n  - ${indent(html, '    ')}`, nodes => nodes[0].items[0].children[1].items[0].children],
  'a list item with tabs': [html => `-\t${indent(html, '\t')}`, nodes => nodes[0].items[0].children],
  'a quote': [quote, nodes => nodes[0].children],
  'a list in a quote': [html => quote(`- ${indent(html, '  ')}`), nodes => nodes[0].children[0].items[0].children],
  'a quote in a list': [html => `- ${indent(quote(html), '  ')}`, nodes => nodes[0].items[0].children[0].children],
  'a tip': [html => `::: tip\n${html}\n:::`, nodes => nodes[0].children],
  'a container': [html => `::: card\n${html}\n:::`, nodes => nodes[0].children],
  'a footnote': [html => `a[^1]\n\n[^1]: b\n\n    ${indent(html, '    ')}`, nodes => nodes[1].children.slice(1)],
}

// A parent may have fewer line breaks in the raw text, and a footnote ends with its link back.
function shape(nodes: any[]) {
  return JSON.stringify(nodes, (_key, value) => Array.isArray(value) ? value.filter(node => node?.type !== 'footnote_anchor') : value)
    .replace(/(?:\\n)+"/g, '"')
    .replace(/(?:\\n)+/g, '\\n')
}

describe('html blocks in other blocks', () => {
  for (const [parent, [source, children]] of Object.entries(PARENTS)) {
    for (const [name, sample] of Object.entries(HTML)) {
      // A container takes the indentation off its lines.
      const html = parent === 'a container' ? sample.replace(/^ +/gm, '') : sample
      it(`reads ${name} in ${parent} as at the top level`, () => {
        const expected = parseMarkdownToStructure(html, md, { final: true })
        expect(expected.length).toBeGreaterThan(0)
        for (const text of [source(html), source(html).replace(/\n/g, '\r\n')])
          expect(shape(children(parseMarkdownToStructure(text, md, { final: true })))).toBe(shape(expected))
      })
    }
  }

  it('shows them while they stream in, and ends with the same nodes', () => {
    const stream = getMarkdown('nested-html-blocks-stream')
    const text = `- a\n\n  ${indent(HTML['details with Markdown'], '  ')}\n- b\n\n  ${indent(HTML['a table'], '  ')}\n\nend`
    const seen: boolean[] = []
    for (let end = 1; end <= text.length; end++) {
      const nodes = parseMarkdownToStructure(text.slice(0, end), stream, { final: false }) as any[]
      const details = nodes[0]?.items?.[0]?.children?.find((node: any) => node.tag === 'details')
      if (end >= text.indexOf('x **y') + 1) {
        expect(JSON.stringify(details.children)).toContain('"summary"')
        expect(JSON.stringify(details.children)).toContain('"content":"x')
        seen.push(details.loading)
      }
    }
    expect(seen[0]).toBe(true)
    expect(seen.at(-1)).toBe(false)
    expect(seen.lastIndexOf(true)).toBe(seen.indexOf(false) - 1)
    const last = parseMarkdownToStructure(text, stream, { final: true })
    expect(last).toEqual(parseMarkdownToStructure(text, getMarkdown('nested-html-blocks-stream'), { final: true }))
  })

  it.each(['a quote', 'a list item', 'a tip'])('streams details right after others in %s as siblings', (parent) => {
    const [source, children] = PARENTS[parent]
    const html = HTML['two details without a blank line between them'].replace('<summary>2</summary>\n', '')
    const text = source(html)
    const stream = getMarkdown('nested-html-blocks-siblings')
    const second = text.lastIndexOf('<details>') + '<details>'.length
    for (let end = second; end <= text.length; end++) {
      const nodes = parseMarkdownToStructure(text.slice(0, end), stream, { final: false, streamParse: true, reuseStableTopLevelNodes: true }) as any[]
      const details = children(nodes)
      expect(details.map(node => node.tag), text.slice(0, end)).toEqual(['details', 'details'])
      expect(JSON.stringify(details[0].children)).not.toContain('"content":"y"')
      if (end > text.lastIndexOf('y'))
        expect(JSON.stringify(details[1].children)).toContain('"content":"y"')
      expect(details[0].loading).toBe(false)
    }
    const last = children(parseMarkdownToStructure(text, stream, { final: true }) as any[])
    expect(last.map(node => node.loading)).toEqual([false, false])
    expect(shape(last)).toBe(shape(parseMarkdownToStructure(html, md, { final: true })))
  })

  describe('with many details that are not closed yet', () => {
    const open = (count: number) => Array.from({ length: count }, (_, i) => `<details>\n\ntext ${i}\n\n`).join('')

    // What markdown-it gets to read for one update, which doesn't depend on the machine.
    function readFor(source: string) {
      const stream = getMarkdown('nested-html-blocks-open')
      const parse = stream.parse.bind(stream)
      let read = 0
      stream.parse = (text, env) => {
        read += text.length
        return parse(text, env)
      }
      for (const end of ['', ' a']) {
        read = 0
        parseMarkdownToStructure(source + end, stream, { final: false, streamParse: true, reuseStableTopLevelNodes: true })
      }
      return read
    }

    it.each(['the top level', 'a quote', 'a list item', 'a tip'])('reads no more than twice as much for twice the text in %s', (parent) => {
      const source = (count: number) => parent === 'the top level' ? open(count) : PARENTS[parent][0](open(count))
      const small = readFor(source(200))
      expect(small).toBeGreaterThan(source(200).length)
      expect(readFor(source(400)) / small).toBeLessThan(2.2)
    })

    it('keeps all the text in order', () => {
      const nodes = parseMarkdownToStructure(quote(`${open(40)}end`), md, { final: false }) as any[]
      const shown: string[] = []
      const collect = (node: any) => node.type === 'text' ? shown.push(node.content) : node.children?.forEach(collect)
      nodes.forEach(collect)
      expect(shown).toEqual([...Array.from({ length: 40 }, (_, i) => `text ${i}`), 'end'])
    })
  })

  it('maps them to their lines', () => {
    const text = `# a\n\n- b\n\n  ${indent(HTML['details with Markdown'], '  ')}\n\n  c`
    const nodes = parseMarkdownToStructure(text, md, { final: true, includeSourceMap: true }) as any[]
    const [, details, after] = nodes[1].items[0].children
    expect(details.tag).toBe('details')
    expect(details.sourceMap).toMatchObject({ startLine: 4, endLine: 4 + HTML['details with Markdown'].split('\n').length })
    expect(after.children[0].content).toBe('c')
  })

  it('maps details right after others to their own lines', () => {
    const html = HTML['three details without blank lines between them']
    const [blockquote] = parseMarkdownToStructure(quote(html), md, { final: true, includeSourceMap: true }) as any[]
    expect(blockquote.children.map((node: any) => [node.sourceMap.startLine, node.sourceMap.endLine])).toEqual([[0, 5], [5, 10], [10, 15]])
  })

  it.each([
    ['headings', ['<h2>A</h2>', '<h2>B</h2>', '<h2>C</h2>'], [[0, 1], [1, 2], [2, 3]]],
    ['details', ['<details><summary>1</summary>a</details>', '<details><summary>2</summary>b</details>', '<details><summary>3</summary>c</details>'], [[0, 1], [1, 2], [2, 3]]],
    ['headings of two lines', ['<h2>A\na</h2>', '<h2>B\nb</h2>', '<h2>C\nc</h2>'], [[0, 2], [2, 4], [4, 6]]],
  ])('maps %s right after each other to their own lines and keeps them while streaming', (name, blocks, lines) => {
    const text = quote(blocks.join('\n'))
    const ranges = (nodes: any[]) => nodes[0].children.map((node: any) => [node.sourceMap?.startLine, node.sourceMap?.endLine])
    expect(ranges(parseMarkdownToStructure(text, md, { final: true, includeSourceMap: true }))).toEqual(lines)
    const stream = getMarkdown(`nested-html-blocks-${name}`)
    const options = { final: false, streamParse: true, reuseStableTopLevelNodes: true, includeSourceMap: true }
    for (let end = quote(blocks.slice(0, 2).join('\n')).length; end <= text.length; end++)
      expect(ranges(parseMarkdownToStructure(text.slice(0, end), stream, options)).slice(0, 2), text.slice(0, end)).toEqual(lines.slice(0, 2))
  })

  it('looks at the lines of each token only a few times', () => {
    const count = (blocks: number) => {
      const stream = getMarkdown('nested-html-blocks-lines')
      const parse = stream.parse.bind(stream)
      let reads = 0
      stream.parse = (text, env) => parse(text, env).map((token) => {
        let map = token.map
        Object.defineProperty(token, 'map', {
          configurable: true,
          enumerable: true,
          get: () => {
            reads++
            return map
          },
          set: (value) => { map = value },
        })
        return token
      })
      parseMarkdownToStructure(quote('<h2>A</h2>\n'.repeat(blocks)), stream, { final: true, includeSourceMap: true })
      return reads
    }
    const small = count(200)
    expect(small).toBeGreaterThan(200)
    expect(count(400) / small).toBeLessThan(2.2)
  })

  it('resolves links that the document defines', () => {
    const [list] = parseMarkdownToStructure('- <details>\n  <summary>1</summary>\n\n  [site][x]\n\n  </details>\n\n[x]: https://example.com', md, { final: true }) as any[]
    expect(JSON.stringify(list.items[0].children)).toContain('https://example.com')
  })
})
