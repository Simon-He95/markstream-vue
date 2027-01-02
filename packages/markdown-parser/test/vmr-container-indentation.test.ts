import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

const md = getMarkdown('vmr-container-indentation')

const BODIES = {
  'code in a fence': '```py\ndef a():\n    return 1\n```',
  'code with tabs': '```go\nfunc a() {\n\treturn\n}\n```',
  'an unclosed fence': '```py\nif x:\n    y()',
  'indented code': 'before\n\n    four\n      six',
  'a nested list': '- a\n  - b\n    - c\n- d',
  'a list item with a paragraph': '1. a\n\n   more\n2. b',
  'a fence in a list': '- run\n\n  ```sh\n  if x; then\n    y\n  fi\n  ```',
  'raw HTML': '<div>\n  <b>x</b>\n</div>',
}

function indent(text: string, prefix: string) {
  return text.replace(/^(?=.)/gm, prefix)
}

function children(node: any): unknown {
  return node.children ?? node.items?.[0].children
}

describe('indentation in a ::: container', () => {
  for (const [name, body] of Object.entries(BODIES)) {
    // The container ends its content with newlines, which show in raw HTML and an unclosed fence.
    const shape = (nodes: unknown) => JSON.stringify(nodes).replace(/(?:\\n)+"/g, '"')
    const expected = shape(parseMarkdownToStructure(body, md, { final: true }))

    it(`keeps ${name}`, () => {
      const [container] = parseMarkdownToStructure(`::: card\n${body}\n:::`, md, { final: true }) as any[]
      expect(container.type).toBe('vmr_container')
      expect(shape(container.children)).toBe(expected)
    })

    it(`keeps ${name} while the container is open`, () => {
      const [container] = parseMarkdownToStructure(`::: card\n${body}\n`, md, { final: true }) as any[]
      expect(shape(container.children)).toBe(expected)
    })

    it(`takes the indentation of the container off ${name}`, () => {
      const source = `::: card\n${body}\n:::`
      const [indented] = parseMarkdownToStructure(indent(source, '  '), md, { final: true }) as any[]
      expect(shape(indented.children)).toBe(expected)
      const [list] = parseMarkdownToStructure(`- ${indent(source, '  ').trimStart()}`, md, { final: true }) as any[]
      expect(shape((children(list) as any[])[0].children)).toBe(expected)
      const [quote] = parseMarkdownToStructure(indent(source, '> ').replace(/^$/gm, '>'), md, { final: true }) as any[]
      expect(shape((children(quote) as any[])[0].children)).toBe(expected)
    })
  }

  it('keeps indentation in the raw text', () => {
    const [container] = parseMarkdownToStructure('::: card\n```py\nif x:\n    y()\n```\n:::', md, { final: true }) as any[]
    expect(container.raw).toContain('if x:\n    y()\n')
  })
})
