import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../packages/markdown-parser/src'

const md = getMarkdown('inline-html-comment')

function visible(nodes: any[]): string {
  return nodes.map((node) => {
    const children = node.children ?? node.items
    return Array.isArray(children)
      ? visible(children)
      : String(node.content ?? node.code ?? '')
  }).join('')
}

describe('inline HTML comments', () => {
  it.each([
    ['text <!-- note --> more', 'text  more'],
    ['x <!-- a --> <!-- b --> y', 'x   y'],
    ['**bold <!-- note -->** end', 'bold  end'],
    ['# Title <!-- omit in toc -->', 'Title '],
    ['- item <!-- note -->', 'item '],
  ])('does not display the comment in %j', (markdown, expected) => {
    for (const final of [false, true])
      expect(visible(parseMarkdownToStructure(markdown, md, { final }) as any[])).toBe(expected)
  })

  it('keeps a comment written inside inline code', () => {
    const nodes = parseMarkdownToStructure('use `<!-- note -->` here', md, { final: true }) as any[]
    expect(visible(nodes)).toBe('use <!-- note --> here')
  })
})
