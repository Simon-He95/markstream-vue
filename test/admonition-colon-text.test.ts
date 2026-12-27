import type { ParsedNode } from '../packages/markdown-parser/src/types'
import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../packages/markdown-parser/src'

function textOf(node: any): string {
  if (Array.isArray(node))
    return node.map(textOf).join('')
  if (node.children)
    return textOf(node.children)
  return String(node.content ?? node.code ?? '')
}

function bodyOf(markdown: string, final: boolean) {
  const nodes: ParsedNode[] = parseMarkdownToStructure(markdown, getMarkdown('admonition-colon'), { final })
  expect(nodes[0]?.type).toBe('admonition')
  return textOf((nodes[0] as any).children)
}

describe('colons in an admonition paragraph', () => {
  for (const final of [true, false]) {
    describe(final ? 'final' : 'streaming', () => {
      it.each([
        ['Use port: 3000', 'Use port: 3000'],
        ['Runs at 10:30 every day', 'Runs at 10:30 every day'],
        ['**Note**: read this first', 'Note: read this first'],
        ['The rules are **these**:', 'The rules are these:'],
        ['See https://example.com/a and time 10:30 **bold** end', 'See https://example.com/a and time 10:30 bold end'],
        ['First: a\nsecond line', 'First: a\nsecond line'],
        ['`a:b` c: d `e`', 'a:b c: d e'],
      ])('keeps the text of %j', (body, expected) => {
        expect(bodyOf(`::: tip\n${body}\n:::`, final)).toBe(expected)
        expect(bodyOf(`:::warning Title\n${body}\n:::`, final)).toBe(expected)
      })

      it('hides a closing marker that is not complete yet', () => {
        for (const marker of [':', '::'])
          expect(bodyOf(`::: tip\nUse port: 3000\n${marker}`, final).trimEnd()).toBe('Use port: 3000')
      })
    })
  }
})
