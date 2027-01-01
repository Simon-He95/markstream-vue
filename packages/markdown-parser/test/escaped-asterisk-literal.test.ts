import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

const md = getMarkdown('escaped-asterisk-literal')

function parse(source: string, final: boolean) {
  const [paragraph] = parseMarkdownToStructure(source, md, { final }) as any[]
  return paragraph.children.map((node: any) => [node.type, node.content ?? node.code ?? node.children?.[0]?.content])
}

describe.each([true, false])('escaped asterisks next to other inline nodes (final: %s)', (final) => {
  it.each([
    ['**Price** \\*excl. tax\\*', [['strong', 'Price'], ['text', ' *excl. tax*']]],
    ['`a` \\*\\*b\\*\\*', [['inline_code', 'a'], ['text', ' **b**']]],
    ['\\*a\\* **b**', [['text', '*a* '], ['strong', 'b']]],
    ['[a](https://example.com/*) \\*b\\*', [['link', 'a'], ['text', ' *b*']]],
    ['`a*b` \\*c\\*', [['inline_code', 'a*b'], ['text', ' *c*']]],
    ['Price\n\\*excl. tax\\*', [['text', 'Price\n*excl. tax*']]],
  ])('keeps %j literal', (source, expected) => {
    expect(parse(source, final)).toEqual(expected)
  })

  it('still parses unescaped emphasis beside escaped asterisks', () => {
    expect(parse('\\*a\\* *b*', final)).toEqual([['text', '*a* '], ['emphasis', 'b']])
  })
})

describe.each([true, false])('long paragraph with escaped asterisks (final: %s)', (final) => {
  it('keeps 3200 bold and escaped pairs literal without quadratic rescanning', { timeout: 60_000 }, () => {
    const count = 3200
    const source = Array.from({ length: count }, (_, i) => `**Price${i}** \\*excl. tax\\*`).join(' ')

    const start = performance.now()
    const nodes = parse(source, final)
    const elapsed = performance.now() - start

    expect(nodes).toHaveLength(count * 2)
    expect(nodes.filter(([type]: string[]) => type === 'strong')).toHaveLength(count)
    expect(nodes.filter(([type, content]: string[]) => type === 'text' && content.includes('*excl. tax*'))).toHaveLength(count)
    // Rescanning the paragraph for every text token took several seconds here.
    // The linear cost is tens of milliseconds.
    expect(elapsed, `parsing ${source.length} bytes took ${elapsed.toFixed(1)} ms`).toBeLessThan(1000)
  })
})

function describeNodes(nodes: any[]): any[] {
  return nodes.map(node => [node.type, node.content ?? node.code ?? describeNodes(node.children ?? [])])
}

function parseTree(source: string, final: boolean) {
  const [block] = parseMarkdownToStructure(source, md, { final }) as any[]
  return describeNodes(block.children)
}

describe.each([true, false])('escaped asterisks inside another inline node (final: %s)', (final) => {
  it.each([
    ['**SELECT count(\\*) and sum(\\*)**', [['strong', [['text', 'SELECT count(*) and sum(*)']]]]],
    ['**\\*Required\\***', [['strong', [['text', '*Required*']]]]],
    ['**\\*\\*a\\*\\*** b', [['strong', [['text', '**a**']]], ['text', ' b']]],
    ['*\\*a\\* b*', [['emphasis', [['text', '*a* b']]]]],
    ['~~\\*a\\*~~', [['strikethrough', [['text', '*a*']]]]],
    ['==\\*a\\*==', [['highlight', [['text', '*a*']]]]],
    ['[count(\\*) and sum(\\*)](https://example.com)', [['link', [['text', 'count(*) and sum(*)']]]]],
    ['**[\\*a\\*](https://example.com)**', [['strong', [['link', [['text', '*a*']]]]]]],
    ['# **\\*a\\***', [['strong', [['text', '*a*']]]]],
    ['**`f` takes \\*a\\* now**', [['strong', [['inline_code', 'f'], ['text', ' takes *a* now']]]]],
    ['**a &#42;b&#42;** c', [['strong', [['text', 'a *b*']]], ['text', ' c']]],
  ])('keeps %j literal', (source, expected) => {
    expect(parseTree(source, final)).toEqual(expected)
  })

  it('still parses unescaped emphasis beside escaped asterisks in bold text', () => {
    expect(parseTree('**\\*a\\* and *b* c**', final))
      .toEqual([['strong', [['text', '*a* and '], ['emphasis', [['text', 'b']]], ['text', ' c']]]])
  })
})

describe('escaped asterisks inside an italic span that is still open', () => {
  it('previews the span and keeps the escaped pair literal', () => {
    expect(parseTree('use *a \\*b\\*', false)).toEqual([['text', 'use '], ['emphasis', [['text', 'a *b*']]]])
    expect(parseTree('use *a \\*b\\* c*', false)).toEqual([['text', 'use '], ['emphasis', [['text', 'a *b* c']]]])
  })
})
