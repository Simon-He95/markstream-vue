import { describe, expect, it } from 'vitest'
import { collect } from '../../../test/utils/midstate-utils'
import { getMarkdown, parseMarkdownToStructure } from '../src'

describe('currency dollar text regression', () => {
  it.each([
    ' ($450,000) or communication preference\u2014governed by organizational schemas that define types (text, number, date, etc.),',
    ' ($450) or communication preference\u2014governed by organizational schemas that define types (text, number, date, etc.),',
    'The limit is $450,000 or communication preference governed by schemas that define types (text, number).',
    'The limit is $450 or communication preference governed by schemas that define types (text, number).',
    'Costs rose to $1,200.50, then stabilized through usage patterns (email, sms).',
  ])('keeps currency text as text while streaming: %s', (markdown) => {
    const md = getMarkdown('currency-dollar-text')
    const nodes = parseMarkdownToStructure(markdown, md)
    const serialized = JSON.stringify(nodes)

    expect(collect(nodes as any, 'math_inline')).toHaveLength(0)
    expect(serialized).toContain(markdown.includes('$450') ? '$450' : '$1,200.50')
  })

  it('still treats numeric math followed by an operator as loading math', () => {
    const md = getMarkdown('currency-dollar-leading-math')
    const nodes = parseMarkdownToStructure('$1,000 + x', md)
    const math = collect(nodes as any, 'math_inline')

    expect(math).toHaveLength(1)
    expect(math[0]).toMatchObject({
      content: '1,000 + x',
      loading: true,
      markup: '$',
    })
  })

  it('waits for the word after a slash before showing loading math', () => {
    const math = (markdown: string) =>
      collect(parseMarkdownToStructure(markdown, getMarkdown('currency-dollar-slash')) as any, 'math_inline')

    expect(math('$5/m')).toHaveLength(0)
    expect(math('$5/x + 1')).toMatchObject([{ content: '5/x + 1', loading: true }])
    expect(math('$3/4 = 0.75')).toMatchObject([{ content: '3/4 = 0.75', loading: true }])
    expect(math('$1/n')).toHaveLength(0)
    expect(math('$1/n$')).toMatchObject([{ content: '1/n', loading: false }])
    expect(math('$1/n + 2')).toMatchObject([{ content: '1/n + 2', loading: true }])
    expect(math('$2/3')).toMatchObject([{ content: '2/3', loading: true }])
    expect(math('$5/month$')).toMatchObject([{ content: '5/month', loading: false }])
  })

  it('reads $3-2 as a price range until it is a formula', () => {
    const math = (markdown: string) =>
      collect(parseMarkdownToStructure(markdown, getMarkdown('currency-dollar-range')) as any, 'math_inline')

    expect(math('$3-2')).toHaveLength(0)
    expect(math('$3-2 = 1')).toMatchObject([{ content: '3-2 = 1', loading: true }])
    expect(math('$3-2x')).toMatchObject([{ content: '3-2x', loading: true }])
    expect(math('$3-2$')).toMatchObject([{ content: '3-2', loading: false }])
    expect(math('$10 - 3')).toMatchObject([{ content: '10 - 3', loading: true }])
    expect(math('$5+3')).toMatchObject([{ content: '5+3', loading: true }])
    expect(math('| Plan | Price |\n|---|---|\n| Basic | $5-10 |\n| Pro |')).toHaveLength(0)
  })
})
