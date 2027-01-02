import { getMarkdown, parseMarkdownToStructure } from 'stream-markdown-parser'
import { describe, expect, it } from 'vitest'

describe('math plugin - bracket delimiter false positives', () => {
  it('consumes escaped closing bracket for plain bracket math blocks', () => {
    const md = getMarkdown('mixed-bracket-close')
    const markdown = `[
e^x = 1 + x + \\frac{x^2}{2}
\\]`

    const nodes = parseMarkdownToStructure(markdown, md, { final: true })
    const mathBlock = nodes.find((node: any) => node.type === 'math_block') as any
    expect(mathBlock?.content).toBe('e^x = 1 + x + \\frac{x^2}{2}')
    expect(JSON.stringify(nodes)).not.toContain('"content":"]"')
  })

  it('keeps list labels separate from following bracket math blocks', () => {
    const md = getMarkdown('list-bracket-math')
    const markdown = `- **指数函数**：
[
e^x = 1 + x + \\frac{x^2}{2}
\\]`

    const nodes = parseMarkdownToStructure(markdown, md, { final: true })
    const list = nodes[0] as any
    const mathBlock = nodes[1] as any

    expect(list?.type).toBe('list')
    expect(mathBlock?.type).toBe('math_block')
    expect(mathBlock?.content).toBe('e^x = 1 + x + \\frac{x^2}{2}')
    expect(JSON.stringify(nodes)).not.toContain('"content":"]"')
  })

  it('should not treat JSON arrays as bracket-math blocks', () => {
    const md = getMarkdown('json-array')
    const markdown = `
[
  { "a": 1 },
  { "b": 2 }
]
`
    const tokens = md.parse(markdown, { __markstreamFinal: true }) as any[]
    expect(tokens.some(t => t?.type === 'math_block')).toBe(false)

    const nodes = parseMarkdownToStructure(markdown, md, { final: true })
    expect(nodes.some(n => n.type === 'math_block')).toBe(false)
  })

  it('should not treat numeric arrays as bracket-math blocks', () => {
    const md = getMarkdown('number-array')
    const markdown = `
[
  1,
  2
]
`
    const tokens = md.parse(markdown, { __markstreamFinal: true }) as any[]
    expect(tokens.some(t => t?.type === 'math_block')).toBe(false)

    const nodes = parseMarkdownToStructure(markdown, md, { final: true })
    expect(nodes.some(n => n.type === 'math_block')).toBe(false)
  })

  it.each([
    'https://example.com/a_b',
    'http://example.com/?q=1',
    'www.example.com/docs',
    '2025-01-01',
    '2025-01-01 12:30:45',
    '2025-01-01T12:30:45.123+08:00',
  ])('keeps a bracketed %s line as text', (value) => {
    const md = getMarkdown('bracket-url-date')

    for (const markdown of [`[${value}]`, `[\n${value}\n]`]) {
      for (const final of [false, true]) {
        const nodes = parseMarkdownToStructure(markdown, md, { final })
        expect(nodes.map(node => node.type)).toEqual(['paragraph'])
      }
    }
  })

  it.each([
    'REDACTED',
    'Yes/No',
    'City, State/Province',
    'Insert date/time here',
    'Photo (left)',
    'نام/نام خانوادگی',
    '2-3 sentences about the company',
    '10+ years of experience',
    'Step 1/3',
    'Date: 12/05/2024',
    'GPT-4 output',
  ])('keeps the bracketed words %s as text', (value) => {
    const md = getMarkdown('bracket-words')

    for (const markdown of [`[${value}]`, `[\n${value}\n]`, `- [${value}]`]) {
      for (const final of [false, true]) {
        const nodes = parseMarkdownToStructure(markdown, md, { final })
        expect(JSON.stringify(nodes)).not.toContain('"math_block"')
      }
    }
  })

  it.each(['x', 'H_2O', 'dy/dx', 'sin x / cos x', 'PV/nRT', 'NaCl', 'speed = distance / time'])('still parses the bracketed formula %s as math', (value) => {
    const md = getMarkdown('bracket-formula')
    const nodes = parseMarkdownToStructure(`[${value}]`, md, { final: true })

    expect(nodes.map(node => node.type)).toEqual(['math_block'])
  })

  it('still parses a bracketed subtraction as math', () => {
    const md = getMarkdown('bracket-subtraction')
    const nodes = parseMarkdownToStructure('[2025-1]', md, { final: true })

    expect(nodes.map(node => node.type)).toEqual(['math_block'])
  })
})
