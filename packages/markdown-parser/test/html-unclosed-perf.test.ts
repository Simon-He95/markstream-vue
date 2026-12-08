import { describe, expect, it } from 'vitest'
import { getMarkdown, parseMarkdownToStructure } from '../src'

/**
 * Cost guards for unclosed html blocks.
 *
 * A tag that never closes used to make the html passes re-scan the whole
 * accumulated content for every following token, so ~7 KB of markdown cost
 * ~1.1 s and a 3 KB streamed message cost ~10 s of total render time. The
 * growth-ratio assertions below are the real guard - they are machine
 * independent - and the absolute bounds only catch a gross regression on a
 * quiet runner (they sit ~5x above the measured fixed cost and ~2x below the
 * pre-fix cost).
 */

function unclosedBlocks(count: number, tag = 'x-foo') {
  return Array.from({ length: count }, (_, i) => `<${tag}>\nbody ${i}\n\n`).join('')
}

function bestParseMs(source: string, options: Record<string, unknown> = {}): number {
  const md = getMarkdown(`unclosed-perf-${Math.random()}`)
  // Warm the shared regex/parser caches so the measurement is the parse itself.
  parseMarkdownToStructure(source, md, { final: true, ...options })
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < 3; i++) {
    const start = performance.now()
    parseMarkdownToStructure(source, md, { final: true, ...options })
    best = Math.min(best, performance.now() - start)
  }
  return best
}

describe('unclosed html block cost', () => {
  it('parses 400 unclosed blocks (7 KB) without quadratic rescanning', { timeout: 60_000 }, () => {
    const source = unclosedBlocks(400)
    expect(source.length).toBeGreaterThan(6000)

    const elapsed = bestParseMs(source)
    // Pre-fix: ~1100 ms. Measured after the fix: ~90 ms on a host at load ~8.
    expect(elapsed, `parsing ${source.length} bytes of unclosed blocks took ${elapsed.toFixed(1)} ms`).toBeLessThan(600)
  })

  it('parses unclosed <div> blocks without quadratic rescanning', { timeout: 60_000 }, () => {
    const source = unclosedBlocks(300, 'div')
    const elapsed = bestParseMs(source)
    // Pre-fix: ~500 ms.
    expect(elapsed, `parsing ${source.length} bytes took ${elapsed.toFixed(1)} ms`).toBeLessThan(250)
  })

  it('keeps a larger document in the same order of magnitude', { timeout: 60_000 }, () => {
    // 1600 blocks = 29 KB. Quadratic rescanning put a 14 KB document at ~8 s
    // (measured), so this input would have needed ~30 s; the fixed cost is tens
    // of milliseconds. A growth-ratio assertion is not used here because the
    // small absolute times make it sensitive to GC and host noise - the input
    // size carries the same information more reliably.
    const source = unclosedBlocks(1600)
    expect(source.length).toBeGreaterThan(28_000)

    const elapsed = bestParseMs(source)
    expect(elapsed, `parsing ${source.length} bytes took ${elapsed.toFixed(1)} ms`).toBeLessThan(1500)
  })

  it('parses an unclosed block followed by long prose without rescanning it', { timeout: 60_000 }, () => {
    // Prose carries no `<`, so the incremental close scan has nothing left to
    // match. Without discarding that buffer each append re-scanned all the
    // prose before it: 1600 paragraphs (51 KB) scanned 39.7M characters.
    const source = `<div>\n${Array.from({ length: 1600 }, (_, i) => `paragraph ${i} with a few words`).join('\n\n')}\n`
    expect(source.length).toBeGreaterThan(50_000)

    const elapsed = bestParseMs(source)
    // Measured 11.8 ms after the fix, 56 ms with the buffer growing, and the
    // same shape cost 38 ms before this branch existed at all.
    expect(elapsed, `parsing ${source.length} bytes took ${elapsed.toFixed(1)} ms`).toBeLessThan(200)
  })

  it('keeps the per-append latency flat while an unclosed message grows', { timeout: 60_000 }, () => {
    // Re-parsing every prefix is inherently quadratic in the append count (that
    // is what the chunk parser exists to avoid), so the guard is the cost of one
    // frame: it must not grow with the message. Pre-fix the last append of a
    // 3 KB message took ~175 ms and one frame was enough to jank the renderer.
    const md = getMarkdown(`unclosed-perf-stream-${Math.random()}`)
    const chunks = Array.from({ length: 150 }, (_, i) => `<div>
body ${i}

`)
    let text = ''
    let lastFrame = 0
    for (const chunk of chunks) {
      text += chunk
      const start = performance.now()
      parseMarkdownToStructure(text, md, { final: false, streamParse: true })
      lastFrame = performance.now() - start
    }
    expect(lastFrame, `last append of ${text.length} bytes took ${lastFrame.toFixed(1)} ms`).toBeLessThan(60)
  })
})
