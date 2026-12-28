import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

let paragraphTextCounter = 0

function paragraphText(markdown: string, options: { final?: boolean, streamParse?: boolean } = {}) {
  const md = getMarkdown(`trailing-marker-${paragraphTextCounter++}`)
  const nodes = parseMarkdownToStructure(markdown, md, {
    final: options.final ?? true,
    streamParse: options.streamParse ?? false,
  })
  const first = nodes[0] as { type?: string, children?: Array<{ content?: string, raw?: string }>, raw?: string } | undefined
  if (first?.type === 'paragraph') {
    return (first.children ?? []).map(child => child.content ?? child.raw ?? '').join('|')
  }
  return first?.raw ?? ''
}

describe('trailing mid-state marker stripping', () => {
  it('preserves real trailing characters in final parses', () => {
    expect(paragraphText('plain text(')).toBe('plain text(')
    expect(paragraphText('value *')).toBe('value *')
    expect(paragraphText('2 * 3 *')).toBe('2 * 3 *')
    expect(paragraphText('trail\\')).toBe('trail\\')
    expect(paragraphText('a\nb\\')).toBe('a\nb\\')
    expect(paragraphText('hello (')).toBe('hello (')
    expect(paragraphText('**bold** text *')).toBe('**bold**| text *')
  })

  it('keeps a punctuation tail after a long run of blank lines', () => {
    const source = `Intro\n${'\n'.repeat(32768)}!`
    const nodes = parseMarkdownToStructure(source, getMarkdown('blank-tail'), { final: false, streamParse: true })
    expect(nodes).toMatchObject([
      { type: 'paragraph', raw: 'Intro' },
      { type: 'paragraph', raw: '!' },
    ])
  })

  it.each([false, true])('keeps a long tilde run literal without creating empty spans (final: %s)', (final) => {
    const source = `Intro ${'~'.repeat(8192)}!`
    const nodes = parseMarkdownToStructure(source, getMarkdown('long-tildes'), { final })
    expect(nodes[0]).toMatchObject({ type: 'paragraph', raw: source, children: [{ type: 'text', content: source, raw: source }] })
  })

  it.each([false, true])('keeps a long asterisk run literal without creating empty spans (final: %s)', (final) => {
    const source = `Intro ${'*'.repeat(8192)}!`
    const nodes = parseMarkdownToStructure(source, getMarkdown('long-markers'), { final })
    expect(nodes[0]).toMatchObject({ type: 'paragraph', raw: source, children: [{ type: 'text', content: source, raw: source }] })
  })

  it('recovers many asterisk runs without exhausting the stack', () => {
    const source = `Intro ${'**** '.repeat(2048)}!`
    const nodes = parseMarkdownToStructure(source, getMarkdown('many-markers'), { final: true, streamParse: false })
    expect(nodes[0]).toMatchObject({ type: 'paragraph', raw: source, children: [{ type: 'text', content: source, raw: source }] })
  })

  it('still strips streaming mid-state markers in non-final parses', () => {
    // In streaming mode the trailing marker is a mid-state artifact and is
    // dropped so the UI does not flash a dangling `(` / `*`.
    const md = getMarkdown(`trailing-marker-stream-${paragraphTextCounter++}`)
    const nodes = parseMarkdownToStructure('plain text(', md, {
      final: false,
      streamParse: true,
    })
    const first = nodes[0] as { type?: string, children?: Array<{ content?: string }> } | undefined
    const text = first?.type === 'paragraph'
      ? (first.children ?? []).map(child => child.content ?? '').join('|')
      : ''
    expect(text).toBe('plain text')
  })
})
