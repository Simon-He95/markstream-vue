import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

let counter = 0

/** Text of the first paragraph, also when it is inside a list item or a quote. */
function firstText(nodes: any[]): string {
  const node = nodes[0]
  if (node.type === 'paragraph')
    return node.children.map((child: any) => child.content ?? child.code ?? (child.type === 'hardbreak' ? '\n' : '')).join('')
  return firstText(node.items ?? node.children)
}

function streamThenFinalize(source: string, streamParse: boolean | 'auto') {
  const md = getMarkdown(`number-only-line-${counter++}`)
  for (let end = 1; end <= source.length; end++)
    parseMarkdownToStructure(source.slice(0, end), md, { final: false, streamParse })
  return parseMarkdownToStructure(source, md, { final: true, streamParse })
}

describe('last line that is only a number', () => {
  const cases = [
    ['The answer is:\n42.', 'The answer is:\n42.'],
    ['Total  \n42.', 'Total\n42.'],
    ['> The answer is:\n> 42.', 'The answer is:\n42.'],
    ['- Released in 2024\n  12', 'Released in 2024\n12'],
    ['- Released in 2024\n  12.', 'Released in 2024\n12.'],
    ['- Released in 2024\n  12.\n- next', 'Released in 2024\n12.'],
    ['1. Use `node`\n   24', 'Use node\n24'],
  ]

  it.each(cases)('keeps %j in a final parse', (source, expected) => {
    const md = getMarkdown(`number-only-line-${counter++}`)
    expect(firstText(parseMarkdownToStructure(source, md, { final: true }))).toBe(expected)
  })

  it.each(cases)('keeps %j when a stream is finalized', (source, expected) => {
    expect(firstText(streamThenFinalize(source, 'auto'))).toBe(expected)
    expect(firstText(streamThenFinalize(source, true))).toBe(expected)
  })

  it('hides only that line while streaming', () => {
    const md = getMarkdown(`number-only-line-${counter++}`)
    const parse = (source: string) => firstText(parseMarkdownToStructure(source, md, { final: false }))
    expect(parse('The answer is:\n42.')).toBe('The answer is:')
    expect(parse('- Released in 2024\n  12.\n- next')).toBe('Released in 2024')
    expect(parse('- See 1.2.\n  3\n- next')).toBe('See 1.2.')
  })
})
