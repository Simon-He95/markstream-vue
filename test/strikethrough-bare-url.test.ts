import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../packages/markdown-parser/src'

function parse(content: string) {
  const nodes = parseMarkdownToStructure(content, getMarkdown('strikethrough-bare-url'), { final: true }) as any[]
  return nodes[0].children
}

describe('strikethrough closing right after a bare URL', () => {
  it.each([
    '~~https://example.com/a~~',
    '~~see https://example.com/a~~',
    '~~see https://example.com/a~~.',
  ])('keeps the closing marker out of the link in %s', (content) => {
    const strikethrough = parse(content).find((node: any) => node.type === 'strikethrough')
    const link = strikethrough?.children.find((node: any) => node.type === 'link')

    expect(link).toMatchObject({ href: 'https://example.com/a', text: 'https://example.com/a' })
  })

  it.each([
    'https://example.com/a~~',
    '~~done~~ https://example.com/a~~',
    '`~~` https://example.com/a~~',
  ])('keeps the URL whole when no strikethrough is open in %s', (content) => {
    const link = parse(content).find((node: any) => node.type === 'link')

    expect(link).toMatchObject({ href: 'https://example.com/a~~' })
  })
})
