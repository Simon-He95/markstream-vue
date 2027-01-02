import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

function show(node: any): string {
  if (node.type === 'text')
    return node.content
  return `<${node.type}>${node.children?.map(show).join('') ?? node.code}</${node.type}>`
}

function parse(markdown: string, final: boolean) {
  const nodes = parseMarkdownToStructure(markdown, getMarkdown('intraword-strong-run'), { final }) as any[]
  return nodes.flatMap(node => node.children).map(show).join('')
}

describe('`**` inside a word does not close a single `*`', () => {
  for (const final of [true, false]) {
    it.each([
      ['x = 2*3**2 + 1', 'x = 2*3**2 + 1'],
      ['area = pi*r**2', 'area = pi*r**2'],
      ['**2*3** is less than 2*3**2', '<strong>2*3</strong> is less than 2*3**2'],
      ['*2**3 is 8*', '<emphasis>2**3 is 8</emphasis>'],
      ['2*3 and *four*', '2*3 and <emphasis>four</emphasis>'],
    ])(`final ${final}: %s`, (markdown, expected) => {
      expect(parse(markdown, final)).toBe(expected)
    })
  }

  it('keeps an open emphasis while streaming', () => {
    expect(parse('*2**3 is', false)).toBe('<emphasis>2**3 is</emphasis>')
    expect(parse('*2**3 is', true)).toBe('*2**3 is')
  })

  it.each([
    ['2*3**2 **bold**', '2*3**2 ', '2*3**2 <strong>bold</strong>'],
    ['*a ** b* c', null, '<emphasis>a ** b</emphasis> c'],
  ])('streams %s one character at a time', (markdown, stable, expected) => {
    const md = getMarkdown('intraword-strong-run-stream')
    const options = { final: false, streamParse: true, reuseStableTopLevelNodes: true } as const
    const frames = Array.from(markdown, (_, i) => {
      const nodes = parseMarkdownToStructure(markdown.slice(0, i + 1), md, options) as any[]
      return nodes.flatMap(node => node.children ?? []).map(show).join('')
    })
    // Once the exponent is there, the formula stays text in every frame.
    if (stable) {
      for (const frame of frames.slice(stable.length))
        expect(frame.startsWith(stable)).toBe(true)
    }
    expect(frames.at(-1)).toBe(expected)
    expect(parse(markdown, true)).toBe(expected)
  })

  it.each([
    ['*2**3 is 8 **bold** end*', '*2**3', '<emphasis>2**3 is 8 <strong>bold</strong> end</emphasis>'],
    ['*a **b** c*', '*a', '<emphasis>a <strong>b</strong> c</emphasis>'],
  ])('keeps the emphasis of %s in every frame', (markdown, start, expected) => {
    const md = getMarkdown('intraword-strong-run-pending')
    for (let end = start.length; end <= markdown.length; end++) {
      const [paragraph] = parseMarkdownToStructure(markdown.slice(0, end), md, { final: false, streamParse: true, reuseStableTopLevelNodes: true }) as any[]
      expect(paragraph.children[0].type, markdown.slice(0, end)).toBe('emphasis')
      // The stars behind a space are no text while it's open what they begin.
      if (/\s\*+$/.test(markdown.slice(0, end)))
        expect(show(paragraph.children[0])).not.toMatch(/\*<\/emphasis>$/)
    }
    expect(parse(markdown, true)).toBe(expected)
    expect(parse(markdown, false)).toBe(expected)
  })

  it.each([
    ['*see \\[doc](url) **b** end*', '<emphasis>see [doc](url) <strong>b</strong> end</emphasis>'],
    ['*see &#91;doc](url) **b** end*', '<emphasis>see [doc](url) <strong>b</strong> end</emphasis>'],
    ['*foo \\*bar\\* **b** end*', '<emphasis>foo *bar* <strong>b</strong> end</emphasis>'],
    ['Say *foo &#42;bar&#42; **b** end*', 'Say <emphasis>foo *bar* <strong>b</strong> end</emphasis>'],
  ])('keeps literal delimiters inside the emphasis of %s in every frame', (markdown, expected) => {
    const md = getMarkdown('intraword-strong-run-literal')
    for (let end = markdown.indexOf(' **b'); end <= markdown.length; end++) {
      const prefix = markdown.slice(0, end)
      const [paragraph] = parseMarkdownToStructure(prefix, md, { final: false, streamParse: true, reuseStableTopLevelNodes: true }) as any[]
      const emphasis = paragraph.children.find((node: any) => node.type === 'emphasis')
      // Only the bold word is markup, and only once it's there.
      const types = emphasis.children.map((node: any) => node.type).join()
      expect(types, prefix).toMatch(/\*\*b/.test(prefix) ? /^text(,strong(,text)?)?$/ : /^text$/)
      expect(show(emphasis), prefix).toContain(/\[|&#91;/.test(markdown) ? 'see [doc](url)' : 'foo *bar*')
    }
    expect(parse(markdown, true)).toBe(expected)
    expect(parse(markdown, false)).toBe(expected)
  })

  it('leaves a star with spaces around it as text', () => {
    expect(parse('*a * b', false)).toBe('*a * b')
    expect(parse('*a *', true)).toBe('*a *')
  })
})
