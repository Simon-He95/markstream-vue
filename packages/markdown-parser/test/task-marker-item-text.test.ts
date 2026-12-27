import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

let counter = 0

function parse(markdown: string, final: boolean, enableMath = true) {
  const md = getMarkdown(`task-marker-item-text-${counter++}`, { enableMath })
  return parseMarkdownToStructure(markdown, md, { final }) as any[]
}

function firstItem(markdown: string, final: boolean, enableMath = true) {
  return parse(markdown, final, enableMath)[0].items[0].children[0].children as any[]
}

/** Visible text of the item, with a checkbox shown as `☑` / `☐`. */
function itemText(markdown: string, final: boolean, enableMath = true) {
  const walk = (node: any): string => {
    if (node.type === 'checkbox_input')
      return node.checked ? '☑' : '☐'
    return node.children?.map(walk).join('') ?? String(node.content ?? node.code ?? '')
  }
  return firstItem(markdown, final, enableMath).map(walk).join('')
}

describe('list item text that only looks like a task marker', () => {
  // GFM: a task marker is `[ ]` or `[x]` followed by whitespace.
  const cases: [markdown: string, text: string][] = [
    ['- [X-ray] scan of the hand', '[X-ray] scan of the hand'],
    ['1. [x86] build', '[x86] build'],
    ['- [xUnit] **bold** `code`', '[xUnit] bold code'],
    ['- [x]done', '[x]done'],
    ['- [x]**done**', '[x]done'],
    ['- [x**2**] squared', '[x2] squared'],
    ['- [] x marks the spot', '[] x marks the spot'],
    ['- first\n  [xyz] second', 'first\n[xyz] second'],
  ]

  for (const [markdown, text] of cases) {
    it(`keeps ${JSON.stringify(markdown)}`, () => {
      expect(itemText(markdown, true)).toBe(text)
      expect(itemText(markdown, false)).toBe(text)
    })
  }

  it('keeps an unfinished marker as text in a final parse', () => {
    expect(itemText('- [x', true)).toBe('[x')
  })

  it('shows a link as soon as its destination starts', () => {
    expect(firstItem('- [X (Twitter)](', false)).toMatchObject([
      { type: 'link', loading: true, text: 'X (Twitter)' },
    ])
  })
})

describe('real task markers still become checkboxes', () => {
  it('parses complete markers', () => {
    for (const final of [true, false]) {
      expect(itemText('- [x] done', final)).toBe('☑ done')
      expect(itemText('- [X] done', final)).toBe('☑ done')
      expect(itemText('- [ ] todo', final)).toBe('☐ todo')
    }
  })

  it.each([true, false])('keeps checked tasks and their tab-separated labels (final: %s)', (final) => {
    expect(itemText('- [x]\tdone', final)).toBe('☑\tdone')
    expect(itemText('1. [X]\t**done**', final)).toBe('☑\tdone')
    expect(itemText('- [x]\t\\*done\\*', final)).toBe('☑\t*done*')
    expect(itemText('- \\[x]\tdone', final)).toBe('[x]\tdone')
  })

  it('previews a checked marker while it is being typed', () => {
    expect(itemText('- [x', false)).toBe('☑')
    expect(itemText('- [X', false)).toBe('☑')
  })

  it('keeps a marker without text on its line', () => {
    for (const final of [true, false]) {
      expect(itemText('- [x]', final, false)).toBe('☑')
      expect(itemText('- [x]\n  done', final, false)).toBe('☑\ndone')
    }
  })
})
