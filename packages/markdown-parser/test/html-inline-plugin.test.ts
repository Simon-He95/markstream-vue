import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

// Focus tests on the core plugin behavior added in fixHtmlInline

describe('fixHtmlInline core plugin', () => {
  it('expands single-token inline <a> with inner text', () => {
    const md = getMarkdown()
    const markdown = `<a href="https://example.com">Here</a>`
    const nodes = parseMarkdownToStructure(markdown, md)
    // nodes[0] should be paragraph with a link child
    const para = nodes[0] as any
    expect(para.type).toBe('paragraph')
    const link = para.children.find((c: any) => c.type === 'link')
    expect(link).toBeDefined()
    expect(link.href).toBe('https://example.com')
    expect(link.children?.[0]?.content).toBe('Here')
  })

  it('handles attribute values containing ">" inside quotes when splitting open tag', () => {
    const md = getMarkdown()
    const markdown = `<a href="https://example.com?q=a>b&x=1">Here</a>`
    const nodes = parseMarkdownToStructure(markdown, md)
    const para = nodes[0] as any
    const link = para.children.find((c: any) => c.type === 'link')
    expect(link).toBeDefined()
    expect(link.href).toBe('https://example.com?q=a>b&x=1')
    expect(link.children?.[0]?.content).toBe('Here')
  })

  it('treats void/self-closing tag inline as single html chunk (fallback to inline_code)', () => {
    const md = getMarkdown()
    const markdown = `before <img src="/x.png" alt="pic" /> after`
    const nodes = parseMarkdownToStructure(markdown, md)
    const para = nodes[0] as any
    expect(para.type).toBe('paragraph')
    const htmlInline = para.children.find((c: any) => c.type === 'html_inline')
    expect(htmlInline).toBeDefined()
    expect(htmlInline.content).toContain('<img')
    // Ensure no weird closing tag was synthesized in output
    expect(String(htmlInline.content)).not.toContain('</img>')
  })

  // An `html_block` that starts with a closing tag takes its "tag" from the
  // next `<...` run in the block, and markdown-it keeps the following lines in
  // that block. The text is author controlled, so it must never be compiled
  // into a RegExp as a pattern.
  it('keeps a tag-like run out of the RegExp compiler', () => {
    const markdown = '</div>\n<(\n</x>\nok\n'
    expect(() => parseMarkdownToStructure(markdown, getMarkdown())).not.toThrow()
    expect(() => parseMarkdownToStructure(markdown, getMarkdown(), { final: true })).not.toThrow()
    // The renderer parses streaming content with `streamParse`, so that path
    // needs the same guarantee.
    expect(() => parseMarkdownToStructure(markdown, getMarkdown(), { streamParse: true })).not.toThrow()
    expect(() => parseMarkdownToStructure(markdown, getMarkdown(), { streamParse: true, final: true })).not.toThrow()
  })

  it('does not backtrack on a tag-like run with nested quantifiers', () => {
    // Without escaping, this input is a ReDoS: the close-tag pattern becomes
    // `</\s*(a+)+b\s*>`, which takes 59s at this length and doubles per extra
    // `a`. With escaping it is a literal that cannot match, so the parse stays
    // in the same shape as any other unterminated block.
    const markdown = `</div>\n<(a+)+b\n</${'a'.repeat(30)}\nok\n`
    const start = performance.now()
    const nodes = parseMarkdownToStructure(markdown, getMarkdown(), { final: true }) as any[]
    const block = nodes.find(node => node.type === 'html_block')
    expect(block).toBeDefined()
    expect(String(block.content)).toContain(`</${'a'.repeat(30)}`)
    expect(performance.now() - start).toBeLessThan(5000)
  })

  it('matches a tag name with regex metacharacters literally', () => {
    // `a.b` used unescaped also matches `aXb`, which splits the block at a
    // closing tag that does not belong to it. Escaped, `</aXb>` is not a close,
    // so the trailing newline stays in the block instead of becoming a node.
    const markdown = '</div>\n<a.b>\nhi\n</aXb>\n'
    const nodes = parseMarkdownToStructure(markdown, getMarkdown(), { final: true }) as any[]
    const block = nodes.find(node => node.type === 'html_block')
    expect(block).toBeDefined()
    expect(block.tag).toBe('a.b')
    expect(String(block.content)).toContain('</aXb>\n')
  })

  it('still finds the closing tag of a regular tag name in an html_block', () => {
    // Escaping must not change matching for real tag names, including the
    // characters tag names are allowed to use.
    for (const tag of ['my-el', 'my_el', 'my:el', 'MY-EL']) {
      const markdown = `</div>\n<${tag}>\nhi\n</${tag}>\n`
      const nodes = parseMarkdownToStructure(markdown, getMarkdown(), { final: true }) as any[]
      const block = nodes.find(node => node.type === 'html_block')
      expect(block, tag).toBeDefined()
      expect(block.tag, tag).toBe(tag.toLowerCase())
      expect(String(block.content), tag).toContain(`</${tag}>`)
      expect(block.loading, tag).toBe(false)
    }
  })
})
