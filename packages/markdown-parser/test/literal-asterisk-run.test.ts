import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

const md = getMarkdown('literal-asterisk-run')

function parse(source: string, final: boolean) {
  const [paragraph] = parseMarkdownToStructure(source, md, { final }) as any[]
  return paragraph.children.map((node: any) => [node.type, node.content ?? node.code ?? node.children?.[0]?.content])
}

describe.each([true, false])('runs of four or more asterisks inside text (final: %s)', (final) => {
  it.each([
    ['PIN: **** (hidden)', [['text', 'PIN: **** (hidden)']]],
    ['Card **** **** **** 1234', [['text', 'Card **** **** **** 1234']]],
    ['Password: ****** (hidden)', [['text', 'Password: ****** (hidden)']]],
    ['a ***** b', [['text', 'a ***** b']]],
    ['User: ****\nTeam: core', [['text', 'User: ****\nTeam: core']]],
    ['Use **** or `code`', [['text', 'Use **** or '], ['inline_code', 'code']]],
    ['**Password: ****** (hidden)**', [['strong', 'Password: ****** (hidden)']]],
  ])('keeps %j literal', (source, expected) => {
    expect(parse(source, final)).toEqual(expected)
  })

  it.each([
    ['a container', '::: tip\nCard **** (hidden)\n:::'],
    ['a named container', '::: note-box\nCard **** (hidden)\n:::'],
    ['a table cell', '| a |\n| - |\n| Card **** (hidden) |'],
    ['a quote', '> Card **** (hidden)'],
  ])('keeps them in %s', (_, source) => {
    const json = JSON.stringify(parseMarkdownToStructure(source, md, { final }))
    expect(json).toContain('"content":"Card **** (hidden)"')
    expect(json).not.toContain('"type":"strong"')
  })

  it('still parses strong text around and inside such runs', () => {
    expect(parse('**** **a** ****b**** c', final)).toEqual([
      ['text', '**** '],
      ['strong', 'a'],
      ['text', ' '],
      ['strong', undefined],
      ['text', ' c'],
    ])
  })
})

describe.each([true, false])('asterisk runs that do not pair with each other (final: %s)', (final) => {
  it.each([
    'Card ****1234, PIN: ****',
    'Card ****1234, PIN: ****, CVV: ***',
    'Card *****1234 or *****5678',
    'Cards **** and ****1234, PIN: ****.',
    'See *1, PIN: ****',
    'PIN (*****) or (****)',
    'PIN a**b****',
  ])('keeps %j literal', (source) => {
    expect(parse(source, final)).toEqual([['text', source]])
    expect(parse(`**Note:** ${source}`, final)).toEqual([['strong', 'Note:'], ['text', ` ${source}`]])
  })

  it('keeps the nested strong nodes of a run that is closed', () => {
    const [paragraph] = parseMarkdownToStructure('****b****', md, { final }) as any[]
    expect(paragraph.children).toMatchObject([
      { type: 'strong', children: [{ type: 'strong', children: [{ type: 'text', content: 'b' }] }] },
    ])
  })
})

it.each([true, false])('gives a shorter closing run the asterisks next to the text (final: %s)', (final) => {
  expect(parse('*******card5a**。', final)).toEqual([['text', '*****'], ['strong', 'card5a'], ['text', '。']])
})

it('keeps the asterisks of a mask in strong text that is still open', () => {
  expect(parse('**Password: ****', false)).toEqual([['strong', 'Password: ****']])
  expect(parse('**Password: ****', true)).toEqual([['text', '**Password: ****']])
})

it('previews real openers after a mask and leaves literal markers alone', () => {
  expect(parse('PIN: **** and **bold', false)).toEqual([['text', 'PIN: **** and '], ['strong', 'bold']])
  expect(parse('PIN: **** and *next', false)).toEqual([['text', 'PIN: **** and '], ['emphasis', 'next']])
  expect(parse('PIN: **** and &#42;next', false)).toEqual([['text', 'PIN: **** and *next']])
  expect(parse('PIN: **** and *!', false)).toEqual([['text', 'PIN: **** and *!']])
  expect(parse('`****` *next', false)).toEqual([['inline_code', '****'], ['text', ' '], ['emphasis', 'next']])
  expect(parse('PIN: **** `code` **next', false)).toEqual([['text', 'PIN: **** '], ['inline_code', 'code'], ['text', ' '], ['strong', 'next']])
})

it.each([true, false])('keeps CJK punctuation and strong boundaries around masks (final: %s)', (final) => {
  expect(parse('说明**「A」**。 PIN: ****', final)).toEqual([['text', '说明'], ['strong', '「A」'], ['text', '。 PIN: ****']])
  expect(parse('**快。**Pi PIN: ****', final)).toEqual([['strong', '快。'], ['text', 'Pi PIN: ****']])
  expect(parse('说明。**ok**** end', final)).toEqual([['text', '说明。'], ['strong', 'ok'], ['text', '** end']])
})

it.each([
  ['价格**￥50**元', '￥50'],
  ['示例**"中文"**。', '"中文"'],
  ['说明**：重点**。', '：重点'],
  ['**快。**Pi', '快。'],
])('does not disturb a closed CJK span in %j when appending stars', (start, bold) => {
  for (const tail of [' PIN: ****', ' `****`', ' [site](https://example.com/****)']) {
    const stream = getMarkdown('mask-cjk')
    for (let i = 0; i <= tail.length; i++) {
      const source = start + tail.slice(0, i)
      const [p] = parseMarkdownToStructure(source, stream, { final: false, streamParse: true }) as any[]
      expect(p.children.find((node: any) => node.type === 'strong')?.children[0].content, source).toBe(bold)
    }
    expect(parse(start + tail, true)).toContainEqual(['strong', bold])
  }
})

it.each(['&amp;', '\\!'])('keeps the pending strong type while decoding %s after a mask', (suffix) => {
  const start = 'PIN: **** and **bold'
  const stream = getMarkdown('mask-preview')
  for (let i = 0; i <= suffix.length; i++) {
    const [p] = parseMarkdownToStructure(start + suffix.slice(0, i), stream, { final: false, streamParse: true }) as any[]
    expect(p.children.at(-1).type).toBe('strong')
  }
  expect(parse(start + suffix, false)).toEqual(parse(`${start + suffix}**`, true))
  expect(parse(`PIN: **** ${suffix} **next`, false).at(-1)).toEqual(['strong', 'next'])
})

it.each(['*价格**￥50**元*', '*价格**￥50***', '*说明**「A」**。*'])('preserves nested CJK pairs in %s before a mask', (start) => {
  const stream = getMarkdown('nested-cjk-mask')
  const first = (source: string, final: boolean) => (parseMarkdownToStructure(source, stream, { streamParse: true, final })[0] as any).children[0]
  const before = first(start, false)
  expect(before.children[1].type).toBe('strong')
  expect(first(`${start} PIN: ***`, false)).toEqual(before)
  expect(first(`${start} PIN: ****`, false)).toEqual(before)
  expect(first(`${start} PIN: ****`, true)).toEqual(before)
})

it.each(['[x](x*)', '`*`', '*x*'])('keeps a pending strong before %s', (suffix) => {
  expect(parse(`PIN: **** **bold ${suffix}`, false)[1]).toEqual(['strong', 'bold '])
})

it.each(['PIN: **** ', 'PIN: **** &amp; ', '**Card:** **** ', '`Card` **** ', 'Card **** **** **** 1234 '])('keeps the outer preview while typing a nested span after %s', (prefix) => {
  const stream = getMarkdown('nested-mask-preview')
  for (const suffix of ['**bold ', '**bold *', '**bold *x', '**bold *x*', '**bold *x***']) {
    const [p] = parseMarkdownToStructure(prefix + suffix, stream, { final: false, streamParse: true }) as any[]
    const strong = p.children.find((n: any) => n.type === 'strong' && n.children[0]?.content?.startsWith('bold'))
    expect(strong, suffix).toBeDefined()
    if (suffix === '**bold *x')
      expect(strong.children[1].type).toBe('emphasis')
  }
})

it('keeps decoded asterisks literal in a preview after a mask', () => {
  for (const escape of ['\\*', '&#42;'])
    expect(parse(`PIN: **** **bold ${escape}next`, false)).toEqual([['text', 'PIN: **** **bold *next']])
  expect(parse('PIN: **** *italic **', false)).toEqual([['text', 'PIN: **** '], ['emphasis', 'italic ']])
})

it.each(['R&amp;D', 'A\\!', 'x&#38;y', 'x&amp;y and \\!'])('keeps outer strong around %s while nested emphasis opens', (body) => {
  for (const prefix of ['PIN: **** ', '**Card:** **** ']) {
    const stream = getMarkdown('mask-nested-entity')
    for (const suffix of ['', '*', '*x']) {
      const [p] = parseMarkdownToStructure(`${prefix}**${body} ${suffix}`, stream, { final: false, streamParse: true }) as any[]
      expect(p.children.at(-1).type).toBe('strong')
      if (suffix === '*x')
        expect(p.children.at(-1).children.at(-1).type).toBe('emphasis')
    }
  }
})

it.each(['`code`', '<!-- note -->', '[link](https://example.com)', '**other**'])('isolates a mask from a pending span across %s', (middle) => {
  const stream = getMarkdown('mask-sibling')
  for (const end of ['*', '*x', '*x***']) {
    const [p] = parseMarkdownToStructure(`PIN: **** ${middle} **bold ${end}`, stream, { streamParse: true, final: false }) as any[]
    const strong = p.children.at(-1)
    expect(strong.type).toBe('strong')
    expect(strong.children[0].content).toBe('bold ')
    if (end !== '*')
      expect(strong.children[1].type).toBe('emphasis')
  }
})

describe.each(['&#42;', '&#042;', '&#x2a;', '&#X2A;', '&ast;', '&midast;'])('asterisk written as %s', (reference) => {
  it.each([true, false])('does not close emphasis (final: %s)', (final) => {
    expect(parse(`Mask *!${reference} end`, final)).toEqual([['text', 'Mask *!* end']])
  })

  it('does not close emphasis after a word in a final parse', () => {
    expect(parse(`A *literal${reference} end`, true)).toEqual([['text', 'A *literal* end']])
    expect(parse(`A *x${reference} end`, true)).toEqual([['text', 'A *x* end']])
  })

  it('does not close emphasis when it arrives character by character', () => {
    const stream = getMarkdown(`literal-asterisk-reference-${reference}`)
    const source = `Mask *!${reference} end`
    let nodes: any[] = []
    for (let end = 1; end <= source.length; end++)
      nodes = parseMarkdownToStructure(source.slice(0, end), stream, { final: false, streamParse: true })
    expect(nodes[0].children).toMatchObject([{ type: 'text', content: 'Mask *!* end' }])
  })
})

it.each([true, false])('still closes emphasis with a real asterisk (final: %s)', (final) => {
  expect(parse('A *x* end', final)).toEqual([['text', 'A '], ['emphasis', 'x'], ['text', ' end']])
  expect(parse('See *1 &amp; PIN: ****', final)).toEqual([['text', 'See *1 & PIN: ****']])
})

it('keeps a referenced asterisk inside emphasis in a final parse', () => {
  expect(parse('A *x&#42;* end', true)).toEqual([['text', 'A '], ['emphasis', 'x*'], ['text', ' end']])
})

// Text without a run of four or more asterisks is not touched by the rules above.
describe('emphasis in text without a mask', () => {
  it.each([
    ['M *&gt; *中**.', [
      { type: 'text', content: 'M ' },
      { type: 'emphasis', children: [{ type: 'text', content: '> ' }, { type: 'emphasis', children: [{ type: 'text', content: '中' }] }] },
      { type: 'text', content: '.' },
    ]],
    ['Price *sale**(tax)*€10', [
      { type: 'text', content: 'Price ' },
      { type: 'emphasis', children: [{ type: 'text', content: 'sale' }] },
      { type: 'text', content: '*(tax)*€10' },
    ]],
    ['Price *sale* *(tax)*€10', [
      { type: 'text', content: 'Price ' },
      { type: 'emphasis', children: [{ type: 'text', content: 'sale' }] },
      { type: 'text', content: ' ' },
      { type: 'emphasis', children: [{ type: 'text', content: '(tax)' }] },
      { type: 'text', content: '€10' },
    ]],
  ])('keeps the nodes of %s before and after the stream finishes', (source, expected) => {
    const check = (nodes: any[], length = 1) => {
      expect(nodes).toHaveLength(length)
      expect(nodes[0].children).toHaveLength(expected.length)
      expect(nodes[0].children).toMatchObject(expected)
    }
    const stream = getMarkdown(`emphasis-without-mask-${source}`)
    for (let end = 1; end <= source.length; end++)
      parseMarkdownToStructure(source.slice(0, end), stream, { final: false, streamParse: true })
    for (const final of [false, true])
      check(parseMarkdownToStructure(source, stream, { final, streamParse: true }))
    check(parseMarkdownToStructure(source, getMarkdown('emphasis-without-mask'), { final: true }))
    // A mask in another paragraph makes no difference.
    check(parseMarkdownToStructure(`${source}\n\nPIN: ****`, md, { final: true }), 2)
  })

  it.each([true, false])('keeps the emphasis next to a mask (final: %s)', (final) => {
    expect(parse('Price *sale**(tax)*€10, PIN: ****', final)).toEqual([['text', 'Price '], ['emphasis', 'sale'], ['text', '*(tax)*€10, PIN: ****']])
    expect(parse('Price *sale* *(tax)*€10, PIN: ****', final)).toEqual([['text', 'Price '], ['emphasis', 'sale'], ['text', ' '], ['emphasis', '(tax)'], ['text', '€10, PIN: ****']])
  })
})

describe('emphasis that is closed before a mask', () => {
  const nested = (after: string) => [
    { type: 'text', content: 'M ' },
    { type: 'emphasis', children: [{ type: 'text', content: '> ' }, { type: 'emphasis', children: [{ type: 'text', content: '中' }] }] },
    { type: 'text', content: after },
  ]
  const check = (nodes: any[], after: string) => {
    expect(nodes[0].children).toHaveLength(3)
    expect(nodes[0].children[1].children).toHaveLength(2)
    expect(nodes[0].children).toMatchObject(nested(after))
  }

  it.each([
    ['M *&gt; *中**.', ' PIN: ****', '. PIN: ****'],
    ['M *&gt; *中**. \\*', ' ****1234', '. * ****1234'],
  ])('keeps the closed nodes in %j while typing a mask', (start, suffix, after) => {
    const stream = getMarkdown('closed-before-mask')
    const source = start + suffix
    for (let end = start.length; end <= source.length; end++) {
      const nodes = parseMarkdownToStructure(source.slice(0, end), stream, { final: false, streamParse: true }) as any[]
      expect(nodes[0].children[1]).toMatchObject(nested('')[1])
      expect(nodes[0].children[2].content).toMatch(/^\./)
    }
    for (const final of [false, true])
      check(parseMarkdownToStructure(source, stream, { final, streamParse: true }), after)
    check(parseMarkdownToStructure(source, getMarkdown('closed-before-mask'), { final: true }), after)
  })

  it.each([true, false])('leaves the rest of a closing mask as text (final: %s)', (final) => {
    check(parseMarkdownToStructure('M *&gt; *中*****.', md, { final }), '***.')
  })
})

describe('escaped asterisks in emphasis that a mask closes', () => {
  const text = (content: string) => ({ type: 'text', content })
  const emphasis = (...children: unknown[]) => ({ type: 'emphasis', children })
  const note = { type: 'strong', children: [text('Note')] }

  it.each([
    ['*x \\*中*****.', [emphasis(text('x *中')), text('****.')]],
    ['*x *中*****.', [emphasis(text('x '), emphasis(text('中'))), text('***.')]],
    ['*x \\*a *中*****.', [emphasis(text('x *a '), emphasis(text('中'))), text('***.')]],
    ['*x\\* a*****.', [emphasis(text('x* a')), text('****.')]],
    ['\\*a *中*****.', [text('*a '), emphasis(text('中')), text('****.')]],
    ['**** \\*', [text('**** *')]],
    ['*b. \\******`c`', [text('*b. ******'), { type: 'inline_code', code: 'c' }]],
    ['*a* *x \\*中*****.', [emphasis(text('a')), text(' '), emphasis(text('x *中')), text('****.')]],
  ])('keeps the nodes of %j, also after formatted text', (source, expected) => {
    for (const [input, nodes] of [
      [source, expected],
      [`**Note**: ${source}`, [note, text(': '), ...expected]],
    ] as [string, any[]][]) {
      // Text nodes next to each other are one node.
      const merged = nodes.reduce<any[]>((all, node) => {
        const last = all.at(-1)
        if (last?.type === 'text' && node.type === 'text')
          all[all.length - 1] = text(last.content + node.content)
        else
          all.push(node)
        return all
      }, [])
      const simplify = (node: any): any => node.children
        ? { type: node.type, children: node.children.map(simplify) }
        : node.type === 'inline_code' ? { type: node.type, code: node.code } : { type: node.type, content: node.content }
      const stream = getMarkdown(`escaped-asterisk-${input}`)
      for (let end = 1; end < input.length; end++)
        parseMarkdownToStructure(input.slice(0, end), stream, { final: false, streamParse: true })
      for (const final of [false, true]) {
        const [paragraph] = parseMarkdownToStructure(input, stream, { final, streamParse: true }) as any[]
        expect(paragraph.children.map(simplify)).toEqual(merged)
      }
      const [paragraph] = parseMarkdownToStructure(input, getMarkdown('escaped-asterisk'), { final: true }) as any[]
      expect(paragraph.children.map(simplify)).toEqual(merged)
    }
  })
})

describe.each([true, false])('repeated asterisk runs after formatted text (final: %s)', (final) => {
  it.each([
    ['**Card:** **** **** **** 1234', ['strong', 'Card:']],
    ['*Card* **** **** **** 1234', ['emphasis', 'Card']],
    ['[Card](https://example.com) **** **** **** 1234', ['link', 'Card']],
    ['`Card` **** **** **** 1234', ['inline_code', 'Card']],
  ])('keeps every run of %j', (source, label) => {
    expect(parse(source, final)).toEqual([label, ['text', ' **** **** **** 1234']])
  })

  it('keeps the runs before an unclosed backtick', () => {
    expect(parse('**Card:** **** **** `open', final)).toEqual(final
      ? [['strong', 'Card:'], ['text', ' **** **** `open']]
      : [['strong', 'Card:'], ['text', ' **** **** '], ['inline_code', 'open']])
  })
})

describe.each([true, false])('asterisk run at the end of a paragraph (final: %s)', (final) => {
  const cases: [string, unknown[]][] = [
    ['The password is ****', [['text', 'The password is ****']]],
    ['Password: ******', [['text', 'Password: ******']]],
    ['**PIN:** ******', [['strong', 'PIN:'], ['text', ' ******']]],
    ['`PIN`****', [['inline_code', 'PIN'], ['text', '****']]],
  ]

  it.each(cases)('keeps %j', (source, expected) => {
    expect(parse(source, final)).toEqual(expected)
  })

  it.each(cases)('keeps %j when another block follows', (source, expected) => {
    expect(parse(`${source}\n\nNext`, final)).toEqual(expected)
  })
})

describe('asterisk runs in a stream', () => {
  it('bounds nesting when a single run closes many openers', () => {
    const source = `M ${'*a '.repeat(4000)}*中${'*'.repeat(4001)}.`
    const [paragraph] = parseMarkdownToStructure(source, md, { final: true }) as any[]
    let depth = 0
    let node = paragraph
    while ((node = node.children?.find((child: any) => child.type === 'emphasis')))
      depth++
    expect(depth).toBeGreaterThan(0)
    expect(depth).toBeLessThanOrEqual(100)
  })

  it.each(['auto', true] as const)('keeps a completed paragraph when the next one arrives (streamParse: %s)', (streamParse) => {
    const stream = getMarkdown(`literal-asterisk-run-stream-${streamParse}`)
    const source = '**PIN:** ******\n\nNext'
    let nodes: any[] = []
    for (let end = 1; end <= source.length; end++)
      nodes = parseMarkdownToStructure(source.slice(0, end), stream, { final: false, streamParse })
    expect(nodes).toHaveLength(2)
    expect(nodes[0].children[1]).toMatchObject({ type: 'text', content: ' ******' })
  })

  it('still hides a shorter run that is being typed', () => {
    const [paragraph] = parseMarkdownToStructure('The password is ***', md, { final: false }) as any[]
    expect(paragraph.children[0].content).toBe('The password is ')
    expect(paragraph.children.some((node: any) => node.content?.includes('*'))).toBe(false)
  })
})

describe.each([true, false])('long line with many asterisk runs (final: %s)', (final) => {
  it.each([
    ['separate runs', '**** '],
    ['runs after a word', 'card**** '],
    ['runs mixed with single asterisks', '**** * '],
    ['runs before digits', '*****1234 '],
    ['runs before digits and separate runs', 'Card ****1234, PIN: **** '],
  ])('stays linear with %s', { timeout: 60_000 }, (_, part) => {
    const text = `Start ${part.repeat(8192)}end`

    const start = performance.now()
    const nodes = parse(text, final)
    const elapsed = performance.now() - start

    expect(nodes).toEqual([['text', text]])
    // Rescanning the rest of the line after every run took seconds here.
    expect(elapsed, `parsing ${text.length} bytes took ${elapsed.toFixed(1)} ms`).toBeLessThan(1000)
  })
})

// A warm parser needs less stack, so this has to start in a new process.
describe('long line with many code spans in a cold process', () => {
  const source = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts')).href
  const script = `
    import { getMarkdown, parseMarkdownToStructure } from ${JSON.stringify(source)}
    const [line, final] = JSON.parse(process.env.COLD_PARSE_INPUT)
    const [paragraph] = parseMarkdownToStructure(line, getMarkdown('cold'), { final, streamParse: false })
    process.stdout.write(paragraph.children.map(node => node.content ?? node.code).join(''))
  `

  it.each([
    ['entities', '&#96;x&#96;', true],
    ['entities', '&#96;x&#96;', false],
    ['backslashes', '\\`x\\`', true],
  ])('keeps every group with %s (%s, final: %s)', { timeout: 60_000 }, (_, code, final) => {
    const repeats = 1000
    const line = `Start ${`**** ${code} `.repeat(repeats)}end`
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      encoding: 'utf8',
      env: { ...process.env, COLD_PARSE_INPUT: JSON.stringify([line, final]), NODE_OPTIONS: '' },
    })

    expect(result.stderr).toBe('')
    expect(result.stdout.replaceAll('`', '')).toBe(`Start ${'**** x '.repeat(repeats)}end`)
  })
})
