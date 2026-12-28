/**
 * Micro-benchmark: `final` parse of a paragraph holding many unclosed image
 * destinations (`![alt](https://…` with no closing paren).
 *
 * The math plugin builds "image ranges" once per inline source so `$`/`\`
 * inside an image destination is not treated as math. When the destinations
 * never close, the range builder used to rescan to the end of the source for
 * every `![`, which is O(unclosed × source length); streaming is unaffected
 * because there the first unclosed destination ends the scan.
 *
 * The parity fixture below pins the exact output the fix must preserve, and the
 * scaling assertion compares equal volumes: four paragraphs of N targets cost
 * the same as one paragraph of 4N when the scan is linear, and ~3-4x more while
 * it is quadratic.
 * @vitest-environment node
 */
import type { ParsedNode } from 'stream-markdown-parser'
import { getMarkdown, parseMarkdownToStructure } from 'stream-markdown-parser'
import { describe, expect, it } from 'vitest'

const md = getMarkdown('inline-unclosed-image-bench')

/**
 * One paragraph per case, with the unclosed destinations joined by spaces.
 * `seed` keeps separately measured paragraphs from sharing an identical source.
 */
function makeTargets(count: number, seed = 0) {
  return Array.from({ length: count }, (_, index) => `![a](https://e.com/${seed}/${index}.png`).join(' ')
}

function describeNode(node: any): string {
  if (node?.type === 'text')
    return `text(${JSON.stringify(node.content)})`
  if (node?.type === 'image')
    return `image(src=${JSON.stringify(node.src)},loading=${String(node.loading)})`
  if (node?.type === 'link')
    return `link(href=${JSON.stringify(node.href)},text=${JSON.stringify(node.text)},loading=${String(node.loading)})`
  return String(node?.type)
}

function summarize(nodes: ParsedNode[]): string[] {
  const out: string[] = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object')
      return
    out.push(describeNode(node))
    if (Array.isArray(node.children))
      node.children.forEach(walk)
    if (Array.isArray(node.items))
      node.items.forEach(walk)
  }
  nodes.forEach(walk)
  return out
}

function bestOf(input: string, final: boolean, runs = 3) {
  // Warm every code path once (plugin setup, caches) before timing.
  parseMarkdownToStructure(input, md, { final })
  let best = Number.POSITIVE_INFINITY
  for (let run = 0; run < runs; run++) {
    const start = performance.now()
    parseMarkdownToStructure(input, md, { final })
    best = Math.min(best, performance.now() - start)
  }
  return best
}

/**
 * Compare independent minima so the two sizes need not escape CI contention
 * in the same round. Alternate the order to spread short load spikes across sizes.
 */
function measureScaling(smallInputs: string[], largeInput: string, final: boolean, runs = 9) {
  // A stream caches its last source. Sharing it across sizes would time
  // an append or reset instead of the same warmed parse on each side.
  const largeMd = final ? md : getMarkdown('inline-unclosed-image-bench-large')
  const parseSmall = () => {
    for (const input of smallInputs)
      parseMarkdownToStructure(input, md, { final })
  }
  const parseLarge = () => parseMarkdownToStructure(largeInput, largeMd, { final })
  const measure = (parse: () => void) => {
    const start = performance.now()
    parse()
    return performance.now() - start
  }

  // Warm every code path twice (plugin setup, caches, JIT tier-up) before
  // timing: the first timed repetition would otherwise pay for making the hot
  // loops optimized, which skewed an early quadratic measurement to ~1x.
  for (let pass = 0; pass < 2; pass++) {
    parseSmall()
    parseLarge()
  }

  let smallMs = Number.POSITIVE_INFINITY
  let largeMs = Number.POSITIVE_INFINITY
  for (let run = 0; run < runs; run++) {
    if (run % 2 === 0) {
      smallMs = Math.min(smallMs, measure(parseSmall))
      largeMs = Math.min(largeMs, measure(parseLarge))
    }
    else {
      largeMs = Math.min(largeMs, measure(parseLarge))
      smallMs = Math.min(smallMs, measure(parseSmall))
    }
  }
  return { ratio: largeMs / Math.max(0.001, smallMs), smallMs, largeMs }
}

describe('unclosed image destinations — final parse', () => {
  it('keeps the current output while the destinations stay unclosed', () => {
    // `final`: nothing can arrive any more, so the placeholder becomes the
    // source text, the way a truncated link destination already behaves.
    expect(summarize(parseMarkdownToStructure('![a](https://e.com/a.png', md, { final: true }))).toEqual([
      'paragraph',
      'text("![a](https://e.com/a.png")',
    ])

    // Streaming keeps the progressive placeholder for the same source.
    expect(summarize(parseMarkdownToStructure('![a](https://e.com/a.png', md, { final: false }))).toEqual([
      'paragraph',
      'image(src="https://e.com/a.png",loading=true)',
    ])

    // Mixed with prose and a closed image, so the recovery has to keep both.
    expect(summarize(parseMarkdownToStructure('see ![a](https://e.com/a.png and ![b](b.png)', md, { final: true }))).toEqual([
      'paragraph',
      'text("see ![a](https://e.com/a.png and ")',
      'image(src="b.png",loading=false)',
    ])

    // Two unclosed targets in one paragraph: the text written back for the
    // first one carries the start of the second, which then stays a link.
    expect(summarize(parseMarkdownToStructure('![a](https://e.com/a.png ![b](https://e.com/b.png', md, { final: true }))).toEqual([
      'paragraph',
      'text("![a](https://e.com/a.png ![b](")',
      'link(href="https://e.com/b.png",text="https://e.com/b.png",loading=false)',
      'text("https://e.com/b.png")',
    ])
  })

  it('scales linearly with the number of unclosed destinations at final', () => {
    // Equal volume on both sides: four paragraphs of `small` cost the same as
    // one paragraph with four times the targets when the scan is linear, and
    // ~3.6x more while it is quadratic (measured on 77b08d180, the commit before
    // the scan was made linear). A linear scan leaves the token fold as the only
    // per-paragraph superlinear cost in this shape — it splices the token array
    // once per folded link — so the fixed ratio is not ~1 everywhere; the
    // threshold below is calibrated against what it measures.
    const small = 1600
    const smallInputs = [0, 1, 2, 3].map(seed => makeTargets(small, seed))
    const final = measureScaling(smallInputs, makeTargets(small * 4), true)

    // Streaming is measured on a bigger pair: its absolute times are small, so
    // a ratio at the sizes above is mostly noise there.
    const stream = measureScaling([makeTargets(3200)], makeTargets(12_800), false)

    // Logged only: the token rewrite still grows faster than linear at this size
    // (it splices a growing token array once per folded link), which is a
    // separate cost from the image-range scan fixed here.
    const tailMs = bestOf(makeTargets(12_800), true)

    console.log(
      `[unclosed-image-bench] final ${small}x4=${final.smallMs.toFixed(1)}ms ${small * 4}=${final.largeMs.toFixed(1)}ms ratio=${final.ratio.toFixed(2)}x (equal volume)`,
    )
    console.log(
      `[unclosed-image-bench] stream 3200=${stream.smallMs.toFixed(1)}ms 12800=${stream.largeMs.toFixed(1)}ms ratio=${stream.ratio.toFixed(2)}x (4x input)`,
    )
    console.log(`[unclosed-image-bench] final ${small * 8}=${tailMs.toFixed(1)}ms (logged only)`)

    // Quadratic growth puts this pair at ~3.6x; measured points after the scan
    // was made linear are 1.16 (local), 2.06 (GitHub ubuntu) and 2.08 (GitHub
    // windows), so 3.0 keeps ~44% headroom above the slowest observed CI run
    // while still failing the quadratic curve by a wide margin.
    expect(final.ratio).toBeLessThan(3)
    expect(stream.ratio).toBeLessThan(8)
  }, 120_000)
})
