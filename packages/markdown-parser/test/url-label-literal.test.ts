import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

const md = getMarkdown('url-label-literal')

function findLink(source: string, final: boolean) {
  const [paragraph] = parseMarkdownToStructure(source, md, { final }) as any[]
  return paragraph.children.find((node: any) => node.type === 'link')
}

describe('autolink and bare URL labels', () => {
  it.each([
    ['https://example.com/v1/*/users/*/posts', 'https://example.com/v1/*/users/*/posts'],
    ['see http://a.com/a*b*c now', 'http://a.com/a*b*c'],
    ['<https://example.com/*x*>', 'https://example.com/*x*'],
    ['<https://example.com/**x**>', 'https://example.com/**x**'],
    ['<https://example.com/`x`>', 'https://example.com/`x`'],
  ])('keeps the URL characters in %s', (source, url) => {
    for (const final of [false, true]) {
      const link = findLink(source, final)
      expect(link.text).toBe(url)
      expect(link.children).toEqual([expect.objectContaining({ type: 'text', content: url })])
    }
  })

  it('still parses markdown inside a written link label', () => {
    const link = findLink('[*a* b](https://example.com)', true)
    expect(link.children[0].type).toBe('emphasis')
  })
})
