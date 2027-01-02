import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../packages/markdown-parser/src'

function parse(content: string) {
  const nodes = parseMarkdownToStructure(content, getMarkdown('highlight-insert-bare-url'), { final: true }) as any[]
  return nodes[0].children
}

describe('highlight or insert closing right after a bare URL', () => {
  it.each([
    ['==https://example.com/a==', 'highlight'],
    ['==see https://example.com/a==', 'highlight'],
    ['==see https://example.com/a==.', 'highlight'],
    ['++https://example.com/a++', 'insert'],
    ['++see https://example.com/a++', 'insert'],
  ])('keeps the closing marker out of the link in %s', (content, type) => {
    const span = parse(content).find((node: any) => node.type === type)
    const link = span?.children.find((node: any) => node.type === 'link')

    expect(link).toMatchObject({ href: 'https://example.com/a', text: 'https://example.com/a' })
  })

  it.each([
    ['https://example.com/?token=abc==', 'https://example.com/?token=abc=='],
    ['==done== https://example.com/?token=abc==', 'https://example.com/?token=abc=='],
    ['a == b, see https://example.com/?token=abc==', 'https://example.com/?token=abc=='],
    ['https://example.com/c++', 'https://example.com/c++'],
    ['++added++ https://example.com/c++', 'https://example.com/c++'],
    ['==marked https://example.com/c++', 'https://example.com/c++'],
  ])('keeps the URL whole when no matching span is open in %s', (content, href) => {
    const link = parse(content).find((node: any) => node.type === 'link')

    expect(link).toMatchObject({ href })
  })
})
