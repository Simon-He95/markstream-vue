import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

let counter = 0

function parse(markdown: string, final = true) {
  const md = getMarkdown(`final-literal-markers-${counter++}`)
  return parseMarkdownToStructure(markdown, md, { final }) as any[]
}

/** Concatenated visible text of a node (text + inline code). */
function visibleText(n: any): string {
  if (!n)
    return ''
  if (Array.isArray(n))
    return n.map(visibleText).join('')
  if (n.type === 'text' || n.type === 'plain')
    return String(n.content ?? '')
  if (n.type === 'inline_code')
    return String(n.code ?? '')
  return [...(n.children ?? []), ...(n.items ?? [])].map(visibleText).join('')
}

/** Concatenated visible text of the first block. */
function paragraphText(markdown: string, final = true) {
  return visibleText(parse(markdown, final)[0])
}

describe('literal marker-only text tokens survive a final parse', () => {
  it('keeps a literal trailing asterisk after emphasis', () => {
    // CommonMark: `*italic**` -> <em>italic</em>*
    expect(paragraphText('*italic**')).toBe('italic*')
  })

  it('keeps a literal trailing asterisk after strong', () => {
    // CommonMark: `**bold***` -> <strong>bold</strong>*
    expect(paragraphText('**bold***')).toBe('bold*')
  })

  it('keeps a literal pipe-only paragraph', () => {
    expect(paragraphText('|')).toBe('|')
  })

  it('keeps a lone bracket next to other inline nodes', () => {
    expect(paragraphText('[`code`]')).toBe('[code]')
    expect(paragraphText('**Note**[`code`] text')).toBe('Note[code] text')
    expect(paragraphText('[[1](https://example.com)]')).toBe('[1]')
    expect(paragraphText('[_a_, _b_]')).toBe('[a, b]')
    expect(paragraphText('[')).toBe('[')
  })

  it('keeps a lone bracket at the start of a list item', () => {
    expect(paragraphText('- [`code`] text')).toBe('[code] text')
    expect(paragraphText('- **a** b\n- \\[`c`')).toBe('a b[c')
    // GFM: a task marker needs text after it.
    expect(paragraphText('- [ ]')).toBe('[ ]')
  })

  it('keeps both outer brackets and the text after an inner link', () => {
    const source = '[[hello](inner)](outer) **next**'
    expect(parse(source)[0].children).toMatchObject([
      { type: 'text', content: '[' },
      { type: 'link', href: 'inner', text: 'hello' },
      { type: 'text', content: '](outer) ' },
      { type: 'strong', children: [{ type: 'text', content: 'next' }] },
    ])
  })

  it('keeps a lone less-than sign', () => {
    expect(paragraphText('`a`<`b`')).toBe('a<b')
    expect(paragraphText('<**b**')).toBe('<b')
  })

  it('keeps a line that is only the number 1', () => {
    expect(paragraphText('Total:\n1')).toBe('Total:\n1')
    expect(paragraphText('Total:  \n1')).toBe('Total:1')
    expect(paragraphText('Total:\n1\nitem')).toBe('Total:\n1\nitem')
  })

  it('restores the characters when a streamed document is finalized', () => {
    for (const streamParse of ['auto', true] as const) {
      for (const [markdown, text] of [['[`code`]', '[code]'], ['`a`<`b`', 'a<b'], ['Total:\n1', 'Total:\n1']]) {
        const md = getMarkdown(`final-literal-markers-${counter++}`)
        const source = `${markdown}\n\nend`
        for (let end = 1; end <= source.length; end++)
          parseMarkdownToStructure(source.slice(0, end), md, { streamParse })
        const nodes = parseMarkdownToStructure(source, md, { final: true, streamParse })
        expect(visibleText(nodes[0])).toBe(text)
      }
    }
  })

  it('still hides unfinished lone markers while streaming', () => {
    expect(paragraphText('[', false)).toBe('')
    expect(paragraphText('- [ ', false)).toBe('')
    expect(paragraphText('**a**<', false)).toBe('a')
    expect(paragraphText('Total:\n1', false)).toBe('Total:')
  })

  it('still drops the mid-state asterisk tail while streaming', () => {
    // While streaming, a trailing `*` that never opened anything is the user
    // still typing a delimiter, so the mid-state artifact is still removed.
    expect(paragraphText('*italic**', false)).toBe('italic')
  })
})
