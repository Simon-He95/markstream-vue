import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src/index'

// The tokens of markdown-it-deflist, which apps register themselves, for one term with its definitions.
function deflist(md: any) {
  md.block.ruler.before('paragraph', 'deflist', (state: any, start: number, end: number, silent: boolean) => {
    const marked = (line: number) => line < end && state.getLines(line, line + 1, state.blkIndent, false).startsWith(': ')
    if (silent || !marked(start + 1))
      return false

    state.push('dl_open', 'dl', 1).map = [start, end]
    state.push('dt_open', 'dt', 1).map = [start, start]
    const term = state.push('inline', '', 0)
    term.map = [start, start]
    term.content = state.getLines(start, start + 1, state.blkIndent, false).trim()
    term.children = []
    state.push('dt_close', 'dt', -1)

    let line = start + 1
    while (marked(line)) {
      state.blkIndent += 2
      state.bMarks[line] += state.tShift[line] + 2
      state.tShift[line] = 0
      state.sCount[line] = state.blkIndent
      let next = line + 1
      while (next < end && (state.isEmpty(next) || state.sCount[next] >= state.blkIndent))
        next++
      state.push('dd_open', 'dd', 1).map = [line, next]
      state.md.block.tokenize(state, line, next)
      state.push('dd_close', 'dd', -1)
      state.blkIndent -= 2
      line = next
    }
    state.push('dl_close', 'dl', -1)
    state.line = line
    return true
  })
}

const md = getMarkdown('deflist', { plugin: [deflist] })
const parse = (source: string, options = {}) => parseMarkdownToStructure(source, md, { final: true, ...options }) as any[]
const indent = (source: string) => source.replace(/\n(?=.)/g, '\n  ')

describe('blocks in a definition list', () => {
  const blocks: Record<string, string> = {
    'code': '```js\nrun()\n```',
    'bullet list': '- one\n- two\n  - nested',
    'ordered list': '3. one\n4. two',
    'quote': '> quoted\n>\n> - item',
    'table': '| a | b |\n|---|---|\n| 1 | 2 |',
    'heading': '## Title',
    'math': '$$\nx^2\n$$',
    'rule': '***',
    'tip': '::: tip\nText\n:::',
    'paragraphs': 'one **bold**\n\ntwo',
  }

  for (const [name, source] of Object.entries(blocks)) {
    it(`keeps a ${name}`, () => {
      const [list, ...rest] = parse(`Term\n: First\n\n${indent(`\n${source}`).slice(1)}\n\n  Last`)
      expect(rest).toEqual([])
      expect(list.type).toBe('definition_list')
      expect(list.items).toHaveLength(1)
      expect(list.items[0].definition).toEqual([...parse('First'), ...parse(source), ...parse('Last')])
    })
  }

  it('starts with a block', () => {
    const [list] = parse('Term\n: - one\n  - two')
    expect(list.items[0].definition).toEqual(parse('- one\n- two'))
  })

  it('keeps every definition of a term', () => {
    const [list] = parse('Term\n: First\n: Second\n\n: Third')
    expect(list.items).toHaveLength(1)
    expect(list.items[0].definition).toEqual([...parse('First'), ...parse('Second'), ...parse('Third')])
    expect(list.raw).toBe('Term: First\nSecond\nThird')
  })

  it('keeps the blocks inside another block', () => {
    const [quote] = parse('> Term\n> : ```js\n>   run()\n>   ```')
    expect(quote.children[0].items[0].definition).toEqual(parse('```js\nrun()\n```'))
  })

  it('gives the blocks their place in the source', () => {
    const [list] = parse('Term\n: First\n\n  ```js\n  run()\n  ```', { includeSourceMap: true })
    expect(list.items[0].definition.map((node: any) => node.sourceMap?.startLine ?? node.sourceMap)).toEqual([1, 3])
  })
})
