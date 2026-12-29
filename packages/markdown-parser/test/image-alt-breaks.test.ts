import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

describe('multiline image alt text', () => {
  it.each(['\n', '  \n', '\\\n'])('preserves the line break %j between words', (separator) => {
    const md = getMarkdown('multiline-image-alt')
    const input = `![North${separator}America](map.png)`

    for (const final of [false, true]) {
      const nodes = parseMarkdownToStructure(input, md, { final })
      expect(nodes).toMatchObject([{
        type: 'paragraph',
        children: [{ type: 'image', src: 'map.png', alt: 'North\nAmerica' }],
      }])
    }
  })
})
