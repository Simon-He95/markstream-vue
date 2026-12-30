import { describe, expect, it } from 'vitest'
import { getMarkdown, parseInlineTokens, parseMarkdownToStructure } from '../src'

const md = getMarkdown('escaped-backtick-literal')

function describeNodes(nodes: any[]): any[] {
  return nodes.map(node => [node.type, node.content ?? node.code ?? describeNodes(node.children ?? [])])
}

function parse(source: string, final: boolean) {
  const [block] = parseMarkdownToStructure(source, md, { final }) as any[]
  return describeNodes(block.children)
}

describe.each([true, false])('escaped backticks (final: %s)', (final) => {
  it.each([
    ['Use \\`foo\\` here', [['text', 'Use `foo` here']]],
    ['Press the \\` key', [['text', 'Press the ` key']]],
    ['\\`\\`x\\`\\`', [['text', '``x``']]],
    ['# The \\`x\\` flag', [['text', 'The `x` flag']]],
    ['`a` and \\`b\\`', [['inline_code', 'a'], ['text', ' and `b`']]],
    ['\\`a\\` and `b`', [['text', '`a` and '], ['inline_code', 'b']]],
    ['``a`b`` and \\`c\\`', [['inline_code', 'a`b'], ['text', ' and `c`']]],
    ['`a\\` and \\`b\\`', [['inline_code', 'a\\'], ['text', ' and `b`']]],
    ['\\`a\\`\n\\`b\\`', [['text', '`a`\n`b`']]],
    ['**Use \\`x\\`**', [['strong', [['text', 'Use `x`']]]]],
    ['[\\`x\\`](https://example.com)', [['link', [['text', '`x`']]]]],
    ['Use &#96;x&#96; here', [['text', 'Use `x` here']]],
    ['\\`a\\` [b](https://example.com/`)', [['text', '`a` '], ['link', [['text', 'b']]]]],
  ])('keeps %j literal', (source, expected) => {
    expect(parse(source, final)).toEqual(expected)
  })

  it('stays linear in a long paragraph', { timeout: 60_000 }, () => {
    const count = 3200
    const source = Array.from({ length: count }, (_, i) => `**b${i}** \\\`x\\\``).join(' ')

    const start = performance.now()
    const nodes = parse(source, final)
    const elapsed = performance.now() - start

    expect(nodes).toHaveLength(count * 2)
    expect(nodes.filter(([type]) => type === 'inline_code')).toHaveLength(0)
    expect(elapsed, `parsing ${source.length} bytes took ${elapsed.toFixed(1)} ms`).toBeLessThan(1000)
  })

  it('scales with literal asterisk runs between escaped backticks', { timeout: 60_000 }, () => {
    const measure = (count: number) => {
      const source = `Start ${'**** \\`x\\` '.repeat(count)}end`
      const times = Array.from({ length: 5 }, (_, i) => {
        const start = performance.now()
        const nodes = parse(`${source}${i}`, final)
        const elapsed = performance.now() - start
        expect(nodes.some(([type]) => type === 'inline_code')).toBe(false)
        expect(nodes.map(([, content]) => typeof content === 'string' ? content : '').join('').split('`')).toHaveLength(count * 2 + 1)
        return elapsed
      })
      return Math.min(...times)
    }

    measure(100)
    const elapsed = measure(1000)
    expect(elapsed, `1,000 repeats took ${elapsed.toFixed(1)} ms`).toBeLessThan(1000)
  })
})

describe('unescaped backtick after an escaped one', () => {
  it('previews the open code span while streaming and keeps it literal in a final parse', () => {
    expect(parse('It\\`s `ope', false)).toEqual([['text', 'It`s '], ['inline_code', 'ope']])
    expect(parse('It\\`s `ope', true)).toEqual([['text', 'It`s `ope']])
  })

  it('keeps the escaped pair literal in every frame', () => {
    const before = '2 * 3 \\`x\\` '
    expect(parse(before, false)).toEqual([['text', '2 * 3 `x`']])
    expect(parse(`${before}\`open`, false)).toEqual([['text', '2 * 3 `x` '], ['inline_code', 'open']])
    expect(parse(`${before}\`open\``, false)).toEqual([['text', '2 * 3 `x` '], ['inline_code', 'open']])
  })

  it('keeps an escaped pair literal in a strong span that is still open', () => {
    expect(parse('**use \\`a\\` ', false)).toEqual([['strong', [['text', 'use `a`']]]])
    expect(parse('**use \\`a\\`**', false)).toEqual([['strong', [['text', 'use `a`']]]])
  })

  it('keeps no state between calls', () => {
    const token = { type: 'text', content: 'Use `open' }
    const run = (tokens: any[], raw: string) => describeNodes(parseInlineTokens(tokens, raw, undefined, { final: false }))
    run([token], 'Use \\`open')
    expect(run([token], 'Use `open')).toEqual(run([{ ...token }], 'Use `open'))
  })
})

describe('literal backticks after an unmatched opener', () => {
  it('keeps an unmatched double run literal until both closing ticks arrive', () => {
    const source = 'Use ``x\\`\\` here'
    for (const final of [false, true]) {
      expect(parse(source, final)).toEqual([['text', 'Use ``x`` here']])
      expect(parse(`${source}\``, final)).toEqual([['text', 'Use ``x`` here`']])
      expect(parse(`${source}\`\``, final)).toEqual([['text', 'Use '], ['inline_code', 'x\\`\\` here']])
      expect(parse(`${source} **bold**`, final)).toEqual([['text', 'Use ``x`` here '], ['strong', [['text', 'bold']]]])
    }
  })

  it.each(['x&#96; here', '&#x60; &amp; here', 'x&grave; here'])('preserves the source of %s during preview', (body) => {
    for (let i = 1; i <= body.length; i++) {
      const prefix = body.slice(0, i).trimEnd()
      expect(parse(`Use \`${prefix}`, false)).toEqual([['text', 'Use '], ['inline_code', prefix]])
    }
    expect(parse(`Use \`${body}\``, true)).toEqual([['text', 'Use '], ['inline_code', body]])
  })

  it('decodes the entity as text when the stream ends without a closer', () => {
    expect(parse('Use `x&#96; here', true)).toEqual([['text', 'Use `x` here']])
  })
})
