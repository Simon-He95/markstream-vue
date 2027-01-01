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

  it('maps them to their lines', () => {
    const text = `# a\n\n- b\n\n  ${indent(HTML['details with Markdown'], '  ')}\n\n  c`
    const nodes = parseMarkdownToStructure(text, md, { final: true, includeSourceMap: true }) as any[]
    const [, details, after] = nodes[1].items[0].children
    expect(details.tag).toBe('details')
    expect(details.sourceMap).toMatchObject({ startLine: 4, endLine: 4 + HTML['details with Markdown'].split('\n').length })
    expect(after.children[0].content).toBe('c')
  })

  it('resolves links that the document defines', () => {
    const [list] = parseMarkdownToStructure('- <details>\n  <summary>1</summary>\n\n  [site][x]\n\n  </details>\n\n[x]: https://example.com', md, { final: true }) as any[]
    expect(JSON.stringify(list.items[0].children)).toContain('https://example.com')
  })
})
