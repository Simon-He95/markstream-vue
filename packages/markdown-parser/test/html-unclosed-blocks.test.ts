import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

/**
 * Characterization tests for unclosed html blocks.
 *
 * A tag that never closes makes the html passes swallow everything after it,
 * which used to cost O(n²) per pass. These tests lock the *observable* result
 * (node tree, content, loading, children) at every append boundary, so an
 * optimisation of the merge loop cannot quietly change what the renderer sees.
 *
 * The rule they encode: an incremental parse of a prefix must equal a cold
 * full parse of the same prefix, and a streaming chunk parser must publish the
 * same final tree as a one-shot parse.
 */

function stripSourceMap(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(stripSourceMap)
  if (!value || typeof value !== 'object')
    return value

  const object = value as Record<string, unknown>
  const copy: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(object)) {
    if (key === 'sourceMap')
      continue
    copy[key] = stripSourceMap(entry)
  }
  return copy
}

function parseCold(source: string) {
  return stripSourceMap(parseMarkdownToStructure(source, getMarkdown(`unclosed-cold-${Math.random()}`), {
    final: false,
    streamParse: false,
  }))
}

function parseStreaming(source: string, md: ReturnType<typeof getMarkdown>) {
  return stripSourceMap(parseMarkdownToStructure(source, md, {
    final: false,
    reuseStableTopLevelNodes: true,
    streamParse: true,
  }))
}

function boundariesOf(source: string, steps: number) {
  const size = Math.max(1, Math.ceil(source.length / steps))
  const boundaries: number[] = []
  for (let i = 1; i <= source.length; i += size)
    boundaries.push(Math.min(i, source.length))
  if (boundaries.at(-1) !== source.length)
    boundaries.push(source.length)
  return boundaries
}

function expectStreamingMatchesCold(fullSource: string, steps = 12) {
  const md = getMarkdown(`unclosed-stream-${Math.random()}`)
  for (const end of boundariesOf(fullSource, steps)) {
    const prefix = fullSource.slice(0, end)
    expect(parseStreaming(prefix, md), `prefix ${end}/${fullSource.length}`).toEqual(parseCold(prefix))
  }
  expect(parseStreaming(fullSource, md)).toEqual(parseCold(fullSource))
}

function nodesOf(source: string, options: Record<string, unknown> = {}) {
  return parseMarkdownToStructure(source, getMarkdown(`unclosed-final-${Math.random()}`), {
    final: true,
    ...options,
  }) as Array<Record<string, any>>
}

describe('unclosed html blocks', () => {
  it('streams the same tree as a cold parse while an unknown tag stays open', () => {
    // Every block carries its own `<x-foo>`, so each one is a separate
    // html_block that the merge pass has to fold into the first opener.
    const full = Array.from({ length: 12 }, (_, i) => `<x-foo>\nbody ${i}\n\n`).join('')
    expectStreamingMatchesCold(full)
  })

  it('streams the same tree as a cold parse for an unclosed <div> with markdown inside', () => {
    const full = [
      '<div class="box">',
      'first line',
      '',
      '## heading inside',
      '',
      '- one',
      '- two',
      '',
      '> quote inside',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      'last paragraph',
    ].join('\n')
    expectStreamingMatchesCold(full)
  })

  it('streams the same tree as a cold parse when the closing tag arrives late', () => {
    // The close only shows up in the last chunk, after the opener has absorbed
    // many blocks: the incremental close search must still find exactly the
    // authored close and split the trailing content off.
    const full = [
      '<div>',
      'block a',
      '',
      'block b',
      '',
      'block c',
      '',
      '- item one',
      '- item two',
      '',
      'closing text',
      '</div>',
      '',
      'after the close',
    ].join('\n')
    expectStreamingMatchesCold(full, 14)
  })

  it('streams the same tree as a cold parse with nested same-tag opens inside the wrapper', () => {
    const full = [
      '<div id="outer">',
      '<div id="inner">',
      'inner body',
      '</div>',
      '',
      'between',
      '',
      '<div id="second">',
      'second body',
      '</div>',
      '',
      'tail',
      '</div>',
    ].join('\n')
    expectStreamingMatchesCold(full, 16)
  })

  it('keeps one html_block with a faithful raw while the unknown tag is unclosed', () => {
    const source = Array.from({ length: 6 }, (_, i) => `<x-foo>\nbody ${i}\n\n`).join('')
    const nodes = nodesOf(source)

    expect(nodes).toHaveLength(1)
    expect(nodes[0].type).toBe('html_block')
    expect(nodes[0].tag).toBe('x-foo')
    expect(nodes[0].loading).toBe(false)
    // The merged raw must stay a literal slice of the source, otherwise
    // downstream source mapping and editing break.
    expect(source.includes(String(nodes[0].raw))).toBe(true)
    expect(String(nodes[0].raw).startsWith('<x-foo>')).toBe(true)
    expect(String(nodes[0].raw)).toContain('body 5')
  })

  it('marks the merged block as loading only while streaming', () => {
    const source = '<x-foo>\nbody 0\n\nbody 1\n\nbody 2\n'

    const streaming = parseMarkdownToStructure(source, getMarkdown('unclosed-loading'), {
      final: false,
      streamParse: true,
    }) as Array<Record<string, any>>
    expect(streaming).toHaveLength(1)
    expect(streaming[0].loading).toBe(true)

    const finalized = nodesOf(source)
    expect(finalized).toHaveLength(1)
    expect(finalized[0].loading).toBe(false)
  })

  it('splits trailing content after a close exactly once', () => {
    const source = [
      '<div>',
      'inside',
      '</div>',
      '',
      'outside paragraph',
      '',
      '<div>second</div>',
    ].join('\n')
    const nodes = nodesOf(source)

    expect(nodes.filter(node => node.type === 'html_block')).toHaveLength(2)
    const [first] = nodes
    expect(first.tag).toBe('div')
    expect(String(first.content).trimEnd()).toBe('<div>\ninside\n</div>')
    const trailing = nodes.find(node => node.type === 'paragraph')
    expect(trailing, 'trailing paragraph must survive the split').toBeTruthy()
    expect(JSON.stringify(trailing!.children)).toContain('outside paragraph')
  })

  it('matches a cold parse at every single character boundary', () => {
    // Character-by-character growth is the worst case for the incremental
    // close search: a closing tag can be split across two appends.
    const full = [
      '<x-foo>',
      'alpha',
      '',
      'beta',
      '',
      'gamma',
      '',
      '<div>nested</div>',
      '',
      'omega',
    ].join('\n')

    const md = getMarkdown(`unclosed-char-${Math.random()}`)
    for (let end = 1; end <= full.length; end++) {
      const prefix = full.slice(0, end)
      expect(parseStreaming(prefix, md), `prefix ${end}/${full.length}`).toEqual(parseCold(prefix))
    }
  })

  it('matches a cold parse when the close tag itself is split across appends', () => {
    const md = getMarkdown(`unclosed-split-close-${Math.random()}`)
    const full = ['<div>', 'body one', '', 'body two', '</div>', '', 'after'].join('\n')
    const closeAt = full.indexOf('</div>')

    for (const cut of [closeAt + 1, closeAt + 2, closeAt + 3, closeAt + 5]) {
      const prefix = full.slice(0, cut)
      expect(parseStreaming(prefix, md), `cut after ${cut - closeAt} chars of the close`).toEqual(parseCold(prefix))
    }
  })

  it('does not grow the published content when a prefix is re-parsed', () => {
    // Re-parsing the same prefix (what a re-render does) must be idempotent:
    // content cannot keep accumulating newlines.
    const source = '<x-foo>\nbody 0\n\nbody 1\n'
    const md = getMarkdown('unclosed-idempotent')

    const first = parseMarkdownToStructure(source, md, { final: false, streamParse: true }) as Array<Record<string, any>>
    const second = parseMarkdownToStructure(source, md, { final: false, streamParse: true }) as Array<Record<string, any>>

    expect(second).toEqual(first)
  })
})
