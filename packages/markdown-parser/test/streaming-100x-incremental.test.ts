import type { ListNode, ParsedNode, TableNode } from '../src/types'
import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'
import { disposeParserRuntime, getParserRuntime } from '../src/parser/runtime'

function getReusePrefixCount(md: ReturnType<typeof getMarkdown>): number {
  return Number((md as unknown as Record<string, unknown>).__markstreamLastReusePrefixCount ?? 0)
}

function collectLinks(nodes: ParsedNode[]): ParsedNode[] {
  const out: ParsedNode[] = []
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object')
      return
    const n = node as ParsedNode & { children?: ParsedNode[], items?: ParsedNode[], rows?: ParsedNode[], header?: ParsedNode, cells?: ParsedNode[] }
    if (n.type === 'link')
      out.push(n)
    if (Array.isArray(n.children))
      n.children.forEach(visit)
    if (Array.isArray(n.items))
      n.items.forEach(visit)
    if (Array.isArray(n.rows))
      n.rows.forEach(visit)
    if (n.header)
      visit(n.header)
    if (Array.isArray(n.cells))
      n.cells.forEach(visit)
  }
  nodes.forEach(visit)
  return out
}

describe('100x incremental streaming parser optimizations', () => {
  it('reuses settled prefix across open $$...$$ math blocks and post-close commits with exact cold parity', () => {
    const md = getMarkdown('streaming-100x-math')
    const coldMd = getMarkdown('streaming-100x-math')

    const sections = Array.from({ length: 8 }, (_, idx) => [
      `## Module ${idx + 1}`,
      '',
      `Paragraph ${idx + 1} with **bold**, *italic*, and inline math $x_${idx + 1} + y_${idx + 1}$.`,
      '',
      `> Note ${idx + 1}: steady prefix block.`,
      '',
      '$$',
      `\\sum_{k=1}^{${idx + 3}} \\frac{x_k + ${idx + 1}}{k^2 + 1}`,
      '$$',
      '',
    ].join('\n'))
    const fullDoc = `# Math Stream\n\n${sections.join('\n')}`

    let acc = ''
    let prevNodes: ParsedNode[] = []
    let sawReuseDuringOpenMath = false
    let sawReuseAfterMathClose = false

    const chunkSize = 11
    for (let offset = 0; offset < fullDoc.length; offset += chunkSize) {
      acc = fullDoc.slice(0, Math.min(fullDoc.length, offset + chunkSize))
      const nodes = parseMarkdownToStructure(acc, md, {
        streamParse: true,
        final: false,
        reuseStableTopLevelNodes: true,
      })
      const reuseCount = getReusePrefixCount(md)

      for (let i = 0; i < reuseCount; i++)
        expect(nodes[i]).toBe(prevNodes[i])

      if (offset > 500) {
        const lastNode = nodes[nodes.length - 1] as ParsedNode & { loading?: boolean }
        if (lastNode?.type === 'math_block' && lastNode.loading === true && reuseCount > 0)
          sawReuseDuringOpenMath = true
        if (lastNode?.type === 'math_block' && lastNode.loading === false && reuseCount > 0)
          sawReuseAfterMathClose = true
      }

      if (offset % (chunkSize * 12) === 0 || offset + chunkSize >= fullDoc.length) {
        const cold = parseMarkdownToStructure(acc, coldMd, { streamParse: false, final: false })
        expect(nodes).toEqual(cold)
      }
      prevNodes = nodes
    }

    expect(sawReuseDuringOpenMath).toBe(true)
    expect(sawReuseAfterMathClose).toBe(true)

    const finalNodes = parseMarkdownToStructure(fullDoc, md, {
      streamParse: true,
      final: true,
      reuseStableTopLevelNodes: true,
    })
    const finalReuse = getReusePrefixCount(md)
    expect(finalReuse).toBeGreaterThan(0)
    for (let i = 0; i < finalReuse; i++)
      expect(finalNodes[i]).toBe(prevNodes[i])
    const coldFinal = parseMarkdownToStructure(fullDoc, coldMd, { streamParse: false, final: true })
    expect(finalNodes).toEqual(coldFinal)
  })

  it('invalidates prefix reuse when a late link reference definition arrives in the tail', () => {
    const md = getMarkdown('streaming-100x-late-ref')
    const coldMd = getMarkdown('streaming-100x-late-ref')

    const prefix = '# Intro\n\nSee [late link][ref1] here.\n\nParagraph 2.\n\nParagraph 3.\n\n$$\nx^2 + y^2 = z^2\n$$\n\n'
    const first = parseMarkdownToStructure(prefix, md, {
      streamParse: true,
      final: false,
      reuseStableTopLevelNodes: true,
    })
    expect(collectLinks(first)).toHaveLength(0)

    const withRef = `${prefix}[ref1]: https://example.com/late\n`
    const updated = parseMarkdownToStructure(withRef, md, {
      streamParse: true,
      final: false,
      reuseStableTopLevelNodes: true,
    })
    const cold = parseMarkdownToStructure(withRef, coldMd, { streamParse: false, final: false })
    expect(updated).toEqual(cold)
    expect(collectLinks(updated)).toHaveLength(1)
  })

  it('keeps ListItemNode identity for settled nested list items and matches cold parses', () => {
    const md = getMarkdown('streaming-100x-growing-list')
    const coldMd = getMarkdown('streaming-100x-growing-list')

    const lines = ['# Checklist\n']
    for (let i = 1; i <= 24; i++) {
      lines.push(`- Item **#${i}** with \`code_${i}\` and [link ${i}](https://example.com/${i})`)
      if (i % 5 === 0)
        lines.push(`  - Sub-item ${i}.a nested under item ${i}`)
    }
    const fullDoc = `${lines.join('\n')}\n`

    let acc = ''
    let prevList: ListNode | undefined
    let identityHits = 0
    let identityChecks = 0

    for (let offset = 0; offset < fullDoc.length; offset += 9) {
      acc = fullDoc.slice(0, Math.min(fullDoc.length, offset + 9))
      const nodes = parseMarkdownToStructure(acc, md, {
        streamParse: true,
        final: false,
        reuseStableTopLevelNodes: true,
      })
      const list = nodes.find(n => n.type === 'list') as ListNode | undefined
      if (prevList && list && prevList.items.length >= 6 && list.items.length >= prevList.items.length) {
        const settledCount = prevList.items.length - 2
        for (let k = 0; k < settledCount; k++) {
          identityChecks++
          if (list.items[k] === prevList.items[k])
            identityHits++
        }
      }
      if (offset % 90 === 0 || offset + 9 >= fullDoc.length) {
        const cold = parseMarkdownToStructure(acc, coldMd, { streamParse: false, final: false })
        expect(nodes).toEqual(cold)
      }
      prevList = list
    }

    expect(identityChecks).toBeGreaterThan(100)
    expect(identityHits / identityChecks).toBeGreaterThan(0.95)

    // Transition out of growing list into a paragraph and thematic break
    const afterList = `${fullDoc}\nClosing paragraph after list.\n\n---\n`
    const streamedAfter = parseMarkdownToStructure(afterList, md, {
      streamParse: true,
      final: false,
      reuseStableTopLevelNodes: true,
    })
    const coldAfter = parseMarkdownToStructure(afterList, coldMd, { streamParse: false, final: false })
    expect(streamedAfter).toEqual(coldAfter)

    const finalNodes = parseMarkdownToStructure(afterList, md, {
      streamParse: true,
      final: true,
      reuseStableTopLevelNodes: true,
    })
    const coldFinal = parseMarkdownToStructure(afterList, coldMd, { streamParse: false, final: true })
    expect(finalNodes).toEqual(coldFinal)
  })

  it.each([1, 5])('preserves ordered list start=%i and sourceMap across growing-list slicing (guardrail #5)', (startNum) => {
    const md = getMarkdown(`streaming-100x-ordered-${startNum}`)
    const coldMd = getMarkdown(`streaming-100x-ordered-${startNum}`)

    const lines = ['# Ordered Steps\n']
    for (let i = 0; i < 16; i++)
      lines.push(`${startNum + i}. Step **${startNum + i}** with details`)
    const fullDoc = `${lines.join('\n')}\n`

    let acc = ''
    for (let offset = 0; offset < fullDoc.length; offset += 7) {
      acc = fullDoc.slice(0, Math.min(fullDoc.length, offset + 7))
      const nodes = parseMarkdownToStructure(acc, md, {
        streamParse: true,
        final: false,
        reuseStableTopLevelNodes: true,
        includeSourceMap: true,
      })
      const cold = parseMarkdownToStructure(acc, coldMd, {
        streamParse: false,
        final: false,
        includeSourceMap: true,
      })
      expect(nodes).toEqual(cold)
      const list = nodes.find(n => n.type === 'list') as ListNode | undefined
      const coldList = cold.find(n => n.type === 'list') as ListNode | undefined
      if (list && coldList) {
        expect(list.ordered).toBe(true)
        expect(list.start).toBe(startNum === 1 ? undefined : startNum)
        expect(list.sourceMap?.startLine).toBe(2)
        expect(list.sourceMap?.endLine).toBe(coldList.sourceMap?.endLine)
      }
    }
  })

  it('replays linkifyContext across cached ListItemNodes for filename demotion (guardrail #5)', () => {
    const md = getMarkdown('streaming-100x-list-linkify')
    const coldMd = getMarkdown('streaming-100x-list-linkify')

    const lines = [
      '- 文件名列表如下：',
      '- report-01.md',
      '- report-02.md',
      '- report-03.md',
      '- report-04.md',
      '- report-05.md',
      '- report-06.md',
      '- report-07.md',
      '- report-08.md',
      '- app.com',
      '- docs.io',
      '- readme.md',
    ]
    const fullDoc = `${lines.join('\n')}\n`

    let acc = ''
    for (let offset = 0; offset < fullDoc.length; offset += 5) {
      acc = fullDoc.slice(0, Math.min(fullDoc.length, offset + 5))
      const nodes = parseMarkdownToStructure(acc, md, {
        streamParse: true,
        final: false,
        reuseStableTopLevelNodes: true,
      })
      const cold = parseMarkdownToStructure(acc, coldMd, {
        streamParse: false,
        final: false,
      })
      expect(nodes).toEqual(cold)
      expect(collectLinks(nodes)).toHaveLength(0)
    }
  })

  it('preserves TableRowNode identity for settled body rows in growing tables', () => {
    const md = getMarkdown('streaming-100x-table-rows')
    const coldMd = getMarkdown('streaming-100x-table-rows')

    const lines = [
      '| 文件名 | Status | Latency |',
      '| --- | --- | ---: |',
    ]
    for (let i = 1; i <= 12; i++)
      lines.push(`| report-${i}.md | ok | ${i}ms |`)
    const fullDoc = `${lines.join('\n')}\n`

    let acc = ''
    let prevTable: TableNode | undefined
    let rowIdentityHits = 0
    let rowIdentityChecks = 0

    for (let offset = 0; offset < fullDoc.length; offset += 6) {
      acc = fullDoc.slice(0, Math.min(fullDoc.length, offset + 6))
      const nodes = parseMarkdownToStructure(acc, md, {
        streamParse: true,
        final: false,
        reuseStableTopLevelNodes: true,
      })
      const table = nodes.find(n => n.type === 'table') as TableNode | undefined
      if (prevTable && table && prevTable.rows.length >= 2 && table.rows.length >= prevTable.rows.length) {
        const settled = prevTable.rows.length - 1
        for (let r = 0; r < settled; r++) {
          rowIdentityChecks++
          if (table.rows[r] === prevTable.rows[r])
            rowIdentityHits++
        }
      }
      const cold = parseMarkdownToStructure(acc, coldMd, { streamParse: false, final: false })
      expect(nodes).toEqual(cold)
      prevTable = table
    }

    expect(rowIdentityChecks).toBeGreaterThan(20)
    expect(rowIdentityHits).toBe(rowIdentityChecks)
    expect(collectLinks(parseMarkdownToStructure(fullDoc, md, { streamParse: true, final: true }))).toHaveLength(0)
  })

  it('reuses settled customHtmlTags and closed <details> blocks with exact parity and trailing-newline handling', () => {
    const customHtmlTags = ['thinking']
    const md = getMarkdown('streaming-100x-custom-html', { customHtmlTags })
    const coldMd = getMarkdown('streaming-100x-custom-html', { customHtmlTags })

    const blocks = Array.from({ length: 8 }, (_, idx) => [
      `## Turn ${idx + 1}`,
      '',
      '<thinking>',
      `Reasoning **step ${idx + 1}** with \`token_${idx + 1}\`.`,
      `- sub point ${idx + 1}`,
      '</thinking>',
      '',
      `Summary ${idx + 1}: see [link ${idx + 1}](https://example.com/${idx + 1}).`,
      '',
      '<details>',
      `<summary>Log ${idx + 1}</summary>`,
      '',
      `Body **${idx + 1}** for details.`,
      '',
      '</details>',
      '',
      '',
    ].join('\n'))
    const fullDoc = `# Custom HTML Stream\n\n${blocks.join('')}`

    let acc = ''
    let prevNodes: ParsedNode[] = []
    let maxVerifiedReuse = 0

    for (let offset = 0; offset < fullDoc.length; offset += 13) {
      acc = fullDoc.slice(0, Math.min(fullDoc.length, offset + 13))
      const nodes = parseMarkdownToStructure(acc, md, {
        streamParse: true,
        final: false,
        customHtmlTags,
        reuseStableTopLevelNodes: true,
      })
      const reuseCount = getReusePrefixCount(md)
      if (reuseCount > maxVerifiedReuse)
        maxVerifiedReuse = reuseCount

      for (let i = 0; i < reuseCount; i++)
        expect(nodes[i]).toBe(prevNodes[i])

      if (offset % (13 * 10) === 0 || offset + 13 >= fullDoc.length) {
        const cold = parseMarkdownToStructure(acc, coldMd, {
          streamParse: false,
          final: false,
          customHtmlTags,
        })
        expect(nodes).toEqual(cold)
      }
      prevNodes = nodes
    }

    expect(maxVerifiedReuse).toBeGreaterThan(15)

    // Verify trailing-newline edge case right after </details>
    const withoutNl = fullDoc.replace(/\n+$/, '')
    const withNl = `${withoutNl}\n`
    const mdEdge = getMarkdown('streaming-100x-details-nl', { customHtmlTags })
    const coldEdge = getMarkdown('streaming-100x-details-nl', { customHtmlTags })
    const step1 = parseMarkdownToStructure(withoutNl, mdEdge, { streamParse: true, final: false, customHtmlTags, reuseStableTopLevelNodes: true })
    expect(step1).toEqual(parseMarkdownToStructure(withoutNl, coldEdge, { streamParse: false, final: false, customHtmlTags }))
    const step2 = parseMarkdownToStructure(withNl, mdEdge, { streamParse: true, final: false, customHtmlTags, reuseStableTopLevelNodes: true })
    expect(step2).toEqual(parseMarkdownToStructure(withNl, coldEdge, { streamParse: false, final: false, customHtmlTags }))

    const finalNodes = parseMarkdownToStructure(fullDoc, md, {
      streamParse: true,
      final: true,
      customHtmlTags,
      reuseStableTopLevelNodes: true,
    })
    const finalReuse = getReusePrefixCount(md)
    expect(finalReuse).toBeGreaterThan(15)
    for (let i = 0; i < finalReuse; i++)
      expect(finalNodes[i]).toBe(prevNodes[i])
    expect(finalNodes).toEqual(parseMarkdownToStructure(fullDoc, coldMd, { streamParse: false, final: true, customHtmlTags }))
  })

  it.each([
    { source: '# I\n\n<div>\n\n**b**\n\n</div>\n\n- a\n- b', customHtmlTags: [] },
    { source: '# Intro\n\nAlpha text.\n\nBeta paragraph.\n\n<x-demo>\n\n**bold**\n\n</x-demo>\n\n</details>\n\nEnd', customHtmlTags: ['x-demo'] },
    { source: '# Intro\n\nAlpha text.\n\nBeta paragraph.\n\n<details>\n<summary>Title</summary>\n\n**body**\n\n</details>\n\n<x-demo>\n\n**bold**\n\n</x-demo>\n\nEnd here.', customHtmlTags: ['x-demo'] },
  ])('finalizes a settled HTML wrapper without parsing its body a second time ($customHtmlTags)', ({ source, customHtmlTags }) => {
    const md = getMarkdown('streaming-html-final-boundary', { customHtmlTags })
    const sizes = [3, 7, 2, 5]
    const options = { streamParse: true, reuseStableTopLevelNodes: true, customHtmlTags }
    let streamed: ParsedNode[] = []
    for (let end = 0, i = 0; end < source.length; i++) {
      end += sizes[i % sizes.length]!
      streamed = parseMarkdownToStructure(source.slice(0, end), md, { ...options, final: false })
    }

    const final = parseMarkdownToStructure(source, md, { ...options, final: true })
    const coldMd = getMarkdown('streaming-html-final-boundary-cold', { customHtmlTags })
    expect(final).toEqual(parseMarkdownToStructure(source, coldMd, { customHtmlTags, final: true }))
    const wrapperIndex = streamed.findIndex(node => node.type === 'x-demo' || node.type === 'html_block')
    expect(final[wrapperIndex]).toBe(streamed[wrapperIndex])
  })

  it.each([
    ['nested details', '<div>\n\nopen body\n\n<details>\n<summary>Title</summary>\n\n**body**\n\n</details>\n'],
    ['text appended to a closing details token', '<details>\n<summary>Title</summary>\n\n**body**\n\n</details>\n- last'],
    ['text on a closing details line', '<details>\n<summary>Title</summary>\n\n**body**\n\n</details> text\n\n- a\n- b\n\nAfter'],
    ['task-list labels', '- [x] alpha\n- [ ] beta\n- [x] gamma\n- delta'],
    ['task markers on the next list-item line', '-\n  [x] alpha\n-\n  [ ] beta\n-\n  [X] gamma\n- delta'],
  ])('matches a cold parse for every streamed prefix with %s', (_name, tail) => {
    const source = `# Intro\n\nAlpha text.\n\nBeta paragraph.\n\n${tail}`
    const md = getMarkdown('streaming-html-and-task-lists')
    const coldMd = getMarkdown('streaming-html-and-task-lists-cold')
    const sizes = [3, 7, 2, 5]
    for (let end = 0, i = 0; end < source.length; i++) {
      end += sizes[i % sizes.length]!
      const prefix = source.slice(0, end)
      const streamed = parseMarkdownToStructure(prefix, md, { streamParse: true, reuseStableTopLevelNodes: true, final: false })
      expect(streamed).toEqual(parseMarkdownToStructure(prefix, coldMd, { streamParse: false, final: false }))
    }
    const final = parseMarkdownToStructure(source, md, { streamParse: true, reuseStableTopLevelNodes: true, final: true })
    expect(final).toEqual(parseMarkdownToStructure(source, coldMd, { streamParse: false, final: true }))
  })

  it('keeps the growing-list tokenizer active after a literal task marker in prose', () => {
    const source = 'The literal marker [x] appears here.\n\n- a\n- b\n- c\n- d'
    const md = getMarkdown('literal-task-marker')
    const options = { streamParse: true, reuseStableTopLevelNodes: true, final: false }
    parseMarkdownToStructure(source, md, options)
    expect(getParserRuntime(md).growingListPrefix).toBeDefined()
    const calls = md.stream?.stats?.().total
    parseMarkdownToStructure(`${source} more`, md, options)
    expect(md.stream?.stats?.().total).toBe(calls)
  })

  it.each([
    '<details>\n<summary>Title</summary>\n\n**body**\n\n</details>',
    '<div>\n\nwrapped **bold**\n\n</div>',
    '<div>\n\nwrapped',
  ])('structures HTML arriving in the final batch after a growing list (%s)', (html) => {
    const prefix = '- a\n- b\n- c\n- d'
    const source = `${prefix}\n\n${html}\n\nAfter`
    const md = getMarkdown('list-final-html')
    const options = { streamParse: true, reuseStableTopLevelNodes: true }
    const streamed = parseMarkdownToStructure(prefix, md, options)[0] as ListNode
    const final = parseMarkdownToStructure(source, md, { ...options, final: true })

    expect(final).toEqual(parseMarkdownToStructure(source, getMarkdown('list-final-html-cold'), { final: true }))
    expect((final[0] as ListNode).items[0]).toBe(streamed.items[0])
  })

  it('enforces __markstreamLastReusePrefixCount = 0 guardrails and clears runtime caches on final/reset/dispose', () => {
    const md = getMarkdown('streaming-100x-guardrails')
    const base = '# Title\n\nParagraph 1.\n\nParagraph 2.\n\nParagraph 3.\n\n'
    parseMarkdownToStructure(base, md, { streamParse: true, final: false, reuseStableTopLevelNodes: true })
    const second = `${base}Paragraph 4.\n\n`
    parseMarkdownToStructure(second, md, { streamParse: true, final: false, reuseStableTopLevelNodes: true })
    expect(getReusePrefixCount(md)).toBeGreaterThan(0)

    // postTransformTokens forces 0
    parseMarkdownToStructure(`${second}Paragraph 5.\n\n`, md, {
      streamParse: true,
      final: false,
      reuseStableTopLevelNodes: true,
      postTransformTokens: tokens => tokens,
    })
    expect(getReusePrefixCount(md)).toBe(0)

    // postTransformNodes forces 0
    parseMarkdownToStructure(`${second}Paragraph 5.\n\nParagraph 6.\n\n`, md, {
      streamParse: true,
      final: false,
      reuseStableTopLevelNodes: true,
      postTransformNodes: nodes => nodes,
    })
    expect(getReusePrefixCount(md)).toBe(0)

    // Standalone HTML forces 0
    parseMarkdownToStructure('<div><p>Standalone</p></div>', md, {
      streamParse: true,
      final: false,
      reuseStableTopLevelNodes: true,
    })
    expect(getReusePrefixCount(md)).toBe(0)

    // Final parse with closed prefix reuses prefix, still calls md.stream.reset(), and clears all document caches
    const stream = (md as unknown as { stream?: { reset?: () => void } }).stream
    const originalReset = stream?.reset?.bind(stream)
    let resetCalls = 0
    if (stream && originalReset) {
      stream.reset = () => {
        resetCalls++
        return originalReset()
      }
    }
    const streamedBeforeFinal = parseMarkdownToStructure(second, md, { streamParse: true, final: false, reuseStableTopLevelNodes: true })
    const streamedAgain = parseMarkdownToStructure(`${second}Paragraph 5.\n\n`, md, { streamParse: true, final: false, reuseStableTopLevelNodes: true })
    expect(streamedBeforeFinal.length).toBeGreaterThan(0)
    const finalized = parseMarkdownToStructure(`${second}Paragraph 5.\n\nDone.\n`, md, { streamParse: true, final: true, reuseStableTopLevelNodes: true })
    expect(resetCalls).toBeGreaterThan(0)
    const finalReuse = getReusePrefixCount(md)
    expect(finalReuse).toBeGreaterThan(0)
    for (let i = 0; i < finalReuse; i++)
      expect(finalized[i]).toBe(streamedAgain[i])
    const runtime = getParserRuntime(md)
    expect(runtime.settledBlockPrefix).toBeUndefined()
    expect(runtime.growingListPrefix).toBeUndefined()
    expect(runtime.settledHtmlPrefix).toBeUndefined()
    expect(runtime.tableRowCache.size).toBe(0)
    expect(runtime.lastReturnedTopLevelNodes).toBeUndefined()

    // Non-append final parse forces reusePrefix = 0
    parseMarkdownToStructure('Completely replaced final content.\n', md, { streamParse: true, final: true, reuseStableTopLevelNodes: true })
    expect(getReusePrefixCount(md)).toBe(0)

    // disposeParserRuntime clears cleanly
    disposeParserRuntime(md)
  })

  it('finalizes growing list incrementally keeping settled ListItemNode identity and stream.reset() contract', () => {
    const md = getMarkdown('streaming-100x-growing-list-final')
    const coldMd = getMarkdown('streaming-100x-growing-list-final')
    const stream = (md as unknown as { stream?: { reset?: () => void } }).stream
    const originalReset = stream?.reset?.bind(stream)
    let resetCalls = 0
    if (stream && originalReset) {
      stream.reset = () => {
        resetCalls++
        return originalReset()
      }
    }

    const lines = ['# Finalized List\n']
    for (let i = 1; i <= 30; i++) {
      lines.push(`- Item **#${i}**: verify \`stage_${i}\` with [link-${i}](https://example.com/${i}) and $5.99.`)
      if (i % 10 === 0)
        lines.push(`  - Sub-item ${i}.a nested detail.`)
    }
    const fullDoc = `${lines.join('\n')}\n`

    let prevNodes: ParsedNode[] = []
    for (let offset = 0; offset < fullDoc.length; offset += 24) {
      const slice = fullDoc.slice(0, Math.min(fullDoc.length, offset + 24))
      prevNodes = parseMarkdownToStructure(slice, md, {
        streamParse: true,
        final: false,
        reuseStableTopLevelNodes: true,
      })
    }

    const prevList = prevNodes.find(n => n.type === 'list') as ListNode
    const finalNodes = parseMarkdownToStructure(fullDoc, md, {
      streamParse: true,
      final: true,
      reuseStableTopLevelNodes: true,
    })
    const coldFinal = parseMarkdownToStructure(fullDoc, coldMd, { streamParse: false, final: true })

    expect(resetCalls).toBeGreaterThan(0)
    expect(finalNodes).toEqual(coldFinal)
    expect(getReusePrefixCount(md)).toBe(1)
    expect(finalNodes[0]).toBe(prevNodes[0])

    const finalList = finalNodes.find(n => n.type === 'list') as ListNode
    let reusedItems = 0
    for (let i = 0; i < prevList.items.length - 2; i++) {
      if (finalList.items[i] === prevList.items[i])
        reusedItems++
    }
    expect(reusedItems).toBeGreaterThanOrEqual(prevList.items.length - 3)
  })
})
