import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

function show(node: any): string {
  if (node.type === 'text')
    return node.content
  return `<${node.type}>${node.children?.map(show).join('') ?? node.code}</${node.type}>`
}

function parse(markdown: string, final: boolean) {
  const nodes = parseMarkdownToStructure(markdown, getMarkdown('code-span-run-length'), { final }) as any[]
  return nodes.flatMap(node => node.children).map(show).join('')
}

describe('a code span closes at a run of the same length', () => {
  it.each([
    ['`a`` b', '`a`` b'],
    ['**x `a`` b**', '<strong>x `a`` b</strong>'],
    ['[`a`` b](https://example.com)', '<link>`a`` b</link>'],
    ['``a``` b', '``a``` b'],
    ['`a``b` c', '<inline_code>a``b</inline_code> c'],
  ])('final: %s', (markdown, expected) => {
    expect(parse(markdown, true)).toBe(expected)
  })

  it('previews an open code span up to the end while streaming', () => {
    expect(parse('Type `a`` b', false)).toBe('Type <inline_code>a`` b</inline_code>')
    expect(parse('Type `a`` b`', false)).toBe('Type <inline_code>a`` b</inline_code>')
  })
})
