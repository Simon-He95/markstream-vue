import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

const md = getMarkdown('nested-same-type-spans')

function outline(nodes: any[]): string {
  return nodes.map((node) => {
    if (node.type === 'text')
      return node.content
    if (node.type === 'inline_code')
      return `code(${node.code})`
    return `${node.type}(${outline(node.children ?? [])})`
  }).join('')
}

describe('inline spans nested in a span of the same type', () => {
  it.each([
    ['*foo _bar_ baz*', 'emphasis(foo emphasis(bar) baz)'],
    ['*foo *bar* baz* end', 'emphasis(foo emphasis(bar) baz) end'],
    ['_a *b* c *d* e_', 'emphasis(a emphasis(b) c emphasis(d) e)'],
    ['*a _b *c* d_ e*', 'emphasis(a emphasis(b emphasis(c) d) e)'],
    ['*foo ***bar*** baz*', 'emphasis(foo emphasis(strong(bar)) baz)'],
    ['*foo **x *y* z** bar*', 'emphasis(foo strong(x emphasis(y) z) bar)'],
    ['*foo [a *b* c](u) bar*', 'emphasis(foo link(a emphasis(b) c) bar)'],
    ['*foo *`bar`* baz*', 'emphasis(foo emphasis(code(bar)) baz)'],
    ['~~foo ~~bar~~ baz~~ end', 'strikethrough(foo strikethrough(bar) baz) end'],
    ['==foo ==bar== baz== end', 'highlight(foo highlight(bar) baz) end'],
    ['++foo ++bar++ baz++ end', 'insert(foo insert(bar) baz) end'],
  ])('closes the outer span at its own marker in %s', (markdown, expected) => {
    for (const final of [false, true]) {
      const nodes = parseMarkdownToStructure(markdown, md, { final }) as any[]
      expect(nodes).toHaveLength(1)
      expect(outline(nodes[0].children)).toBe(expected)
    }
  })

  it('keeps adjacent spans of the same type separate', () => {
    const [paragraph] = parseMarkdownToStructure('*a* b *c* ~~d~~ e ~~f~~', md, { final: true }) as any[]
    expect(outline(paragraph.children)).toBe('emphasis(a) b emphasis(c) strikethrough(d) e strikethrough(f)')
  })
})
