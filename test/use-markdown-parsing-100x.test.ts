import type { Ref } from 'vue'
import type { NodeRendererProps } from '../src/types/node-renderer-props'
import { getMarkdown, parseMarkdownToStructure } from 'stream-markdown-parser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, reactive, ref } from 'vue'
import { useMarkdownParsing } from '../src/components/NodeRenderer/composables/useMarkdownParsing'

interface RafHarness {
  pendingCount: () => number
  requestCalls: ReturnType<typeof vi.fn>
  cancelCalls: ReturnType<typeof vi.fn>
  flushNextFrame: () => void
  flushAllFrames: () => void
  restore: () => void
}

function installRafHarness(startId = 1): RafHarness {
  let nextId = startId
  const queue = new Map<number, FrameRequestCallback>()
  const originalRaf = globalThis.requestAnimationFrame
  const originalCaf = globalThis.cancelAnimationFrame

  const requestCalls = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++
    queue.set(id, cb)
    return id
  })
  const cancelCalls = vi.fn((id: number) => {
    queue.delete(id)
  })

  vi.stubGlobal('requestAnimationFrame', requestCalls)
  vi.stubGlobal('cancelAnimationFrame', cancelCalls)

  function flushNextFrame() {
    const entries = Array.from(queue.entries())
    queue.clear()
    for (const [, cb] of entries)
      cb(16.67)
  }

  function flushAllFrames() {
    let guard = 0
    while (queue.size > 0 && guard < 100) {
      flushNextFrame()
      guard += 1
    }
  }

  function restore() {
    vi.stubGlobal('requestAnimationFrame', originalRaf)
    vi.stubGlobal('cancelAnimationFrame', originalCaf)
  }

  return {
    pendingCount: () => queue.size,
    requestCalls,
    cancelCalls,
    flushNextFrame,
    flushAllFrames,
    restore,
  }
}

function createParsingHarness(options: {
  content: Ref<string>
  final?: Ref<boolean>
  smooth?: Ref<boolean>
  debugPerformance?: Ref<boolean>
  customComponents?: Ref<Record<string, unknown>>
  props?: Partial<NodeRendererProps>
  frameCoalescing?: boolean
  logPerf?: ReturnType<typeof vi.fn>
}) {
  const props = reactive({ ...(options.props ?? {}) } as NodeRendererProps)
  const final = options.final ?? ref(false)
  const smooth = options.smooth ?? ref(false)
  const debugPerformance = options.debugPerformance ?? ref(false)
  const logPerf = options.logPerf ?? vi.fn()
  const scope = effectScope()
  const state = scope.run(() => useMarkdownParsing(props, {
    instanceMsgId: `test-100x-${Math.random().toString(36).slice(2)}`,
    renderContent: computed(() => options.content.value),
    effectiveFinal: computed(() => final.value),
    smoothStreamingEnabled: computed(() => smooth.value),
    debugPerformanceEnabled: computed(() => debugPerformance.value),
    customComponentsMap: options.customComponents ? computed(() => options.customComponents!.value) : undefined,
    frameCoalescing: options.frameCoalescing,
    logPerf,
  }))!

  return { props, final, smooth, scope, state, logPerf }
}

describe('useMarkdownParsing 100x optimizations', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shares completed inline runs while extending a word and resumes parsing at markup', () => {
    const content = ref('**Vue** and *text* 组')
    const { state, scope, final } = createParsingHarness({ content, frameCoalescing: false })
    const initial = state.parsedNodes.value
    const snapshot = JSON.stringify(initial)
    const cold = getMarkdown('word-append-check')
    try {
      for (const chunk of ['件', 'abc', '123', ' more words', ' **bold', '**', ' next', 'word', '\n\n# heading']) {
        content.value += chunk
        const nodes = state.parsedNodes.value
        expect(nodes).toEqual(parseMarkdownToStructure(content.value, cold, { streamParse: false, final: false }))
        if (chunk === '件' || chunk === 'abc' || chunk === '123') {
          expect(state.getParsedNodesDirtyStartIndex()).toBe(0)
          expect(Reflect.get(nodes[0], 'children')[0]).toBe(Reflect.get(initial[0], 'children')[0])
        }
      }
      final.value = true
      expect(state.parsedNodes.value).toEqual(parseMarkdownToStructure(content.value, cold, { final: true }))
      expect(JSON.stringify(initial)).toBe(snapshot)
    }
    finally {
      scope.stop()
    }
  })

  it.each(['before parsing', 'between appends'])('runs core rules registered directly %s', (when) => {
    const content = ref('**Vue** word')
    const { state, scope } = createParsingHarness({ content, frameCoalescing: false })
    try {
      if (when === 'between appends')
        expect(state.parsedNodes.value).toHaveLength(1)
      state.mdInstance.value.core.ruler.push('suffix', ({ src, tokens }) => {
        const text = tokens[1].children.find(token => token.content === 'Vue')
        text.content = src.slice(-1)
      })
      expect(state.parsedNodes.value).toHaveLength(1)
      for (const suffix of ['x', 'y']) {
        content.value += suffix
        expect(state.parsedNodes.value[0]).toMatchObject({
          children: [{ type: 'strong', children: [{ content: suffix }] }, { type: 'text' }],
        })
      }
    }
    finally {
      scope.stop()
    }
  })

  describe('leading-idle + steady-state 1/rAF burst coalescer', () => {
    it('flushes leading token synchronously (0ms), coalesces intra-frame bursts to 1/rAF, and returns cleanly to idle', () => {
      const raf = installRafHarness()
      const content = ref('')
      const logPerf = vi.fn()
      const { scope, state } = createParsingHarness({
        content,
        debugPerformance: ref(true),
        frameCoalescing: true,
        logPerf,
      })

      try {
        expect(state.parsedNodes.value).toEqual([])
        expect(raf.pendingCount()).toBe(0)

        // Token #1 arrives while idle -> immediate leading sync flush (0ms latency)
        content.value = 'Hello'
        expect(state.parsedNodes.value).toHaveLength(1)
        expect(state.parsedNodes.value[0]?.raw).toBe('Hello')
        expect(logPerf).toHaveBeenCalledTimes(1)
        expect(raf.pendingCount()).toBe(1)

        // Tokens #2..#200 arrive within the same 16.67ms frame -> coalesced in O(1), no parses
        for (let i = 2; i <= 200; i++)
          content.value += ` w${i}`

        // parsedNodes is still at token #1 until vsync fires
        expect(state.parsedNodes.value[0]?.raw).toBe('Hello')
        expect(logPerf).toHaveBeenCalledTimes(1)
        expect(raf.pendingCount()).toBe(1)

        // Vsync 1 fires -> strictly 1 commit with all 200 tokens, and re-arms for steady-state
        raf.flushNextFrame()
        expect(state.parsedNodes.value[0]?.raw).toBe(content.value)
        expect(logPerf).toHaveBeenCalledTimes(2)
        expect(logPerf.mock.calls[1]?.[1]?.parseCoalescedCount).toBe(199)
        expect(raf.pendingCount()).toBe(1)

        // Frame 2 burst (#201..#400) -> coalesced to strictly 1 flush on Vsync 2
        const afterFrame1 = content.value
        for (let i = 201; i <= 400; i++)
          content.value += ` w${i}`
        expect(state.parsedNodes.value[0]?.raw).toBe(afterFrame1)
        expect(logPerf).toHaveBeenCalledTimes(2)

        raf.flushNextFrame()
        expect(state.parsedNodes.value[0]?.raw).toBe(content.value)
        expect(logPerf).toHaveBeenCalledTimes(3)
        expect(raf.pendingCount()).toBe(1)

        // Vsync 3 fires with NO pending burst -> returns cleanly to idle (zero spinning timers!)
        raf.flushNextFrame()
        expect(raf.pendingCount()).toBe(0)
        expect(logPerf).toHaveBeenCalledTimes(3)

        // Next token after returning to idle -> leading sync flush again (0ms latency)!
        content.value += '\n\nAfter idle pause'
        expect(state.parsedNodes.value).toHaveLength(2)
        expect(state.parsedNodes.value[1]?.raw).toBe('After idle pause')
        expect(logPerf).toHaveBeenCalledTimes(4)
        expect(raf.pendingCount()).toBe(1)
      }
      finally {
        scope.stop()
        raf.restore()
      }
    })

    it('flushes pending intra-frame burst synchronously when final becomes true and cancels armed rAF', () => {
      const raf = installRafHarness()
      const content = ref('')
      const final = ref(false)
      const { scope, state } = createParsingHarness({
        content,
        final,
        frameCoalescing: true,
      })

      try {
        content.value = 'First paragraph'
        expect(state.parsedNodes.value[0]?.raw).toBe('First paragraph')
        expect(raf.pendingCount()).toBe(1)

        // Intra-frame burst
        content.value += ' plus coalesced tail'
        expect(state.parsedNodes.value[0]?.raw).toBe('First paragraph')

        // final becomes true -> 0ms synchronous flush & rAF cancelled
        final.value = true
        expect(state.parsedNodes.value[0]?.raw).toBe('First paragraph plus coalesced tail')
        expect(raf.pendingCount()).toBe(0)
        expect(raf.cancelCalls).toHaveBeenCalled()
      }
      finally {
        scope.stop()
        raf.restore()
      }
    })

    it('cancels trailing idle rAF when final becomes true with no pending content delta', () => {
      const raf = installRafHarness()
      const content = ref('')
      const final = ref(false)
      const { scope, state } = createParsingHarness({
        content,
        final,
        frameCoalescing: true,
      })

      try {
        content.value = 'Done paragraph'
        expect(state.parsedNodes.value[0]?.raw).toBe('Done paragraph')
        expect(raf.pendingCount()).toBe(1)

        final.value = true
        expect(raf.pendingCount()).toBe(0)
        expect(raf.cancelCalls).toHaveBeenCalledTimes(1)
      }
      finally {
        scope.stop()
        raf.restore()
      }
    })

    it('flushes content shrink, same-length replacement, and empty reset synchronously without touching charCodeAt during bursts', () => {
      const raf = installRafHarness()
      const content = ref('')
      const { scope, state } = createParsingHarness({
        content,
        frameCoalescing: true,
      })

      try {
        content.value = 'Alpha beta gamma'
        expect(state.parsedNodes.value[0]?.raw).toBe('Alpha beta gamma')
        expect(raf.pendingCount()).toBe(1)

        // Intra-frame growing burst must NOT call charCodeAt (avoids V8 ConsString flattening)
        const charCodeAtSpy = vi.spyOn(String.prototype, 'charCodeAt')
        for (let i = 0; i < 100; i++)
          content.value += ` token${i}`
        expect(charCodeAtSpy).not.toHaveBeenCalled()
        charCodeAtSpy.mockRestore()
        expect(state.parsedNodes.value[0]?.raw).toBe('Alpha beta gamma')

        // Next rAF flushes the coalesced burst
        raf.flushNextFrame()
        expect(state.parsedNodes.value[0]?.raw).toContain('token99')

        // Shrink -> synchronous flush
        content.value = 'Alpha'
        expect(state.parsedNodes.value[0]?.raw).toBe('Alpha')

        // Same-length replacement -> synchronous flush
        content.value = 'Omega'
        expect(state.parsedNodes.value[0]?.raw).toBe('Omega')

        // Longer replacement while rAF is armed coalesces and applies cleanly on next rAF
        content.value = 'Completely different replacement document'
        expect(state.parsedNodes.value[0]?.raw).toBe('Omega')
        raf.flushNextFrame()
        expect(state.parsedNodes.value[0]?.raw).toBe('Completely different replacement document')

        // Empty reset -> synchronous flush & no dangling rAF
        content.value = ''
        expect(state.parsedNodes.value).toEqual([])
        expect(raf.pendingCount()).toBe(0)
      }
      finally {
        scope.stop()
        raf.restore()
      }
    })

    it('handles rAF frame id 0 and cancels pending rAF on scope dispose', () => {
      const raf = installRafHarness(0)
      const content = ref('')
      const { scope, state } = createParsingHarness({
        content,
        frameCoalescing: true,
      })

      try {
        content.value = 'Start'
        expect(state.parsedNodes.value[0]?.raw).toBe('Start')
        expect(raf.pendingCount()).toBe(1)

        // Second token should coalesce even when parseRafId === 0!
        content.value = 'Start coalesced'
        expect(state.parsedNodes.value[0]?.raw).toBe('Start')

        scope.stop()
        expect(raf.pendingCount()).toBe(0)
        expect(raf.cancelCalls).toHaveBeenCalledWith(0)
      }
      finally {
        raf.restore()
      }
    })

    it('flushes synchronously when requestAnimationFrame is unavailable (SSR / Node)', () => {
      const originalRaf = globalThis.requestAnimationFrame
      vi.stubGlobal('requestAnimationFrame', undefined)
      const content = ref('')
      const { scope, state } = createParsingHarness({
        content,
        frameCoalescing: true,
      })

      try {
        content.value = 'Line 1'
        expect(state.parsedNodes.value[0]?.raw).toBe('Line 1')

        content.value = 'Line 1\n\nLine 2'
        expect(state.parsedNodes.value).toHaveLength(2)
        expect(state.parsedNodes.value[1]?.raw).toBe('Line 2')
      }
      finally {
        scope.stop()
        vi.stubGlobal('requestAnimationFrame', originalRaf)
      }
    })

    it('keeps default behavior synchronous in test environments (Guardrail #1)', () => {
      const raf = installRafHarness()
      const content = ref('')
      const { scope, state } = createParsingHarness({
        content,
      })

      try {
        content.value = 'One'
        expect(state.parsedNodes.value[0]?.raw).toBe('One')
        content.value = 'One two'
        expect(state.parsedNodes.value[0]?.raw).toBe('One two')
        expect(raf.requestCalls).not.toHaveBeenCalled()
      }
      finally {
        scope.stop()
        raf.restore()
      }
    })

    it('flushes pending intra-frame burst synchronously when parseOptions change', () => {
      const raf = installRafHarness()
      const content = ref('')
      const { props, scope, state } = createParsingHarness({
        content,
        frameCoalescing: true,
      })

      try {
        content.value = 'Initial'
        expect(state.parsedNodes.value[0]?.raw).toBe('Initial')
        content.value = 'Initial appended'
        expect(state.parsedNodes.value[0]?.raw).toBe('Initial')

        props.parseOptions = { includeSourceMap: true }
        expect(state.parsedNodes.value[0]?.raw).toBe('Initial appended')
        expect(state.parsedNodes.value[0]?.sourceMap).toEqual({ startLine: 0, endLine: 1 })
        expect(raf.pendingCount()).toBe(0)
      }
      finally {
        scope.stop()
        raf.restore()
      }
    })
  })

  describe('parser direct-reuse prefix handoff & customHtmlTags stability', () => {
    it('preserves settled <thinking> custom component identity across appends while still recovering from caller mutation', () => {
      const content = ref([
        '# Overview',
        '',
        '<thinking>',
        'Step one analysis.',
        '</thinking>',
        '',
        'Paragraph after thinking.',
        '',
        'Streaming tail',
      ].join('\n'))
      const customComponents = ref<Record<string, unknown>>({ thinking: {} })
      const { scope, state } = createParsingHarness({
        content,
        customComponents,
        props: {
          customHtmlTags: ['thinking'],
        },
      })

      try {
        const first = state.parsedNodes.value
        const thinkingIdx = first.findIndex(n => n.type === 'thinking')
        expect(thinkingIdx).toBeGreaterThanOrEqual(1)

        // Append without mutating <thinking>: settled prefix including <thinking> keeps identity
        content.value += ' grows smoothly'
        const second = state.parsedNodes.value
        expect(second[0]).toBe(first[0])
        expect(second[thinkingIdx]).toBe(first[thinkingIdx])
        expect(state.getParsedNodesDirtyStartIndex()).toBeGreaterThan(thinkingIdx)

        // Simulate a hostile custom component mutating its node prop in place
        const mutatedThinking = second[thinkingIdx] as any
        mutatedThinking.content = 'CORRUPTED BY CALLER'
        mutatedThinking.raw = 'CORRUPTED BY CALLER'

        content.value += ' even more'
        const third = state.parsedNodes.value
        expect(third[thinkingIdx]).not.toBe(mutatedThinking)
        expect((third[thinkingIdx] as any).content).toContain('Step one analysis.')
        expect((third[thinkingIdx] as any).raw).not.toBe('CORRUPTED BY CALLER')
        // Unmutated built-in node before the mutated thinking block is still reused
        expect(third[0]).toBe(first[0])
      }
      finally {
        scope.stop()
      }
    })

    it('consumes __markstreamLastReusePrefixCount defensively without over-trusting stale values', () => {
      const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} body text.`).join('\n\n')
      const content = ref(`${paragraphs}\n\n`)
      const logPerf = vi.fn()
      const { final, scope, state } = createParsingHarness({
        content,
        debugPerformance: ref(true),
        logPerf,
      })

      try {
        const first = state.parsedNodes.value
        expect(first).toHaveLength(12)

        // Pre-seed a bogus high prefix count before parse; useMarkdownParsing resets it to 0
        // before calling parseMarkdownToStructure, so stale values can never leak.
        ;(state.mdInstance.value as any).__markstreamLastReusePrefixCount = 9999

        logPerf.mockClear()
        content.value += 'Tail paragraph 13.\n\n'
        const second = state.parsedNodes.value
        expect(second).toHaveLength(13)
        for (let i = 0; i < 12; i++)
          expect(second[i]).toBe(first[i])

        // Transitioning to final with stale count must still perform full final check
        ;(state.mdInstance.value as any).__markstreamLastReusePrefixCount = 9999
        final.value = true
        const third = state.parsedNodes.value
        expect(third).toEqual(
          parseMarkdownToStructure(content.value, getMarkdown('final-check'), { final: true, streamParse: false }),
        )
      }
      finally {
        scope.stop()
      }
    })

    it('skips prefix signature comparisons when parser reports verified __markstreamLastReusePrefixCount', () => {
      const paragraphs = Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1} with **bold** and \`code\`.`).join('\n\n')
      const content = ref(`${paragraphs}\n\n`)
      const logPerf = vi.fn()
      const { scope, state } = createParsingHarness({
        content,
        debugPerformance: ref(true),
        logPerf,
      })

      try {
        const first = state.parsedNodes.value
        expect(first).toHaveLength(20)

        // Simulate WS1 parser setting __markstreamLastReusePrefixCount = 20 during parse.
        let simulatedReusePrefix = 0
        Object.defineProperty(state.mdInstance.value, '__markstreamLastReusePrefixCount', {
          configurable: true,
          get() {
            return simulatedReusePrefix
          },
          set(value: number) {
            // Reset call sets 0 before parse; simulate WS1 populating 20 on read
            simulatedReusePrefix = value === 0 ? 20 : value
          },
        })

        logPerf.mockClear()
        content.value += 'Appended tail paragraph.\n\n'
        const second = state.parsedNodes.value
        expect(second).toHaveLength(21)
        for (let i = 0; i < 20; i++)
          expect(second[i]).toBe(first[i])

        const perfData = logPerf.mock.calls.at(-1)?.[1]
        expect(perfData?.dirtyStartIndex).toBe(20)
        expect(perfData?.stablePrefixNodeCount).toBe(20)
        // All 20 prefix nodes were skipped directly via verified parser handoff!
        expect(perfData?.stabilizeSignatureCallCount).toBe(0)
        expect(perfData?.primeSignatureCallCount).toBe(1)

        // Even if parser over-reports beyond array length, clamping keeps bounds safe
        simulatedReusePrefix = 500
        Object.defineProperty(state.mdInstance.value, '__markstreamLastReusePrefixCount', {
          configurable: true,
          get() {
            return 500
          },
          set() {},
        })
        content.value += 'Second appended paragraph.\n\n'
        const third = state.parsedNodes.value
        expect(third).toHaveLength(22)
        expect(third[20]).toBe(second[20])
      }
      finally {
        scope.stop()
      }
    })

    it('accepts verified __markstreamLastReusePrefixCount on final: true commits and tracks wasLastCommitPrefixAppend', () => {
      const paragraphs = Array.from({ length: 10 }, (_, i) => `Paragraph ${i + 1} settled text.`).join('\n\n')
      const content = ref(`${paragraphs}\n\n`)
      const final = ref(false)
      const logPerf = vi.fn()
      const { scope, state } = createParsingHarness({
        content,
        final,
        debugPerformance: ref(true),
        logPerf,
      })

      try {
        const first = state.parsedNodes.value
        expect(first).toHaveLength(10)
        expect(state.wasLastCommitPrefixAppend?.()).toBe(false)

        // Strict prefix append -> wasLastCommitPrefixAppend() is true
        content.value += 'Tail paragraph.\n\n'
        const second = state.parsedNodes.value
        expect(second).toHaveLength(11)
        expect(state.wasLastCommitPrefixAppend?.()).toBe(true)

        // Simulate WS1-R2 reporting verified closed prefix count = 10 on final: true
        Object.defineProperty(state.mdInstance.value, '__markstreamLastReusePrefixCount', {
          configurable: true,
          get() {
            return 10
          },
          set() {},
        })

        logPerf.mockClear()
        final.value = true
        const third = state.parsedNodes.value
        expect(third).toHaveLength(11)
        expect(state.wasLastCommitPrefixAppend?.()).toBe(false)
        for (let i = 0; i < 10; i++)
          expect(third[i]).toBe(second[i])

        // Non-append replacement -> wasLastCommitPrefixAppend() is false
        final.value = false
        content.value = 'Replaced completely'
        void state.parsedNodes.value
        expect(state.wasLastCommitPrefixAppend?.()).toBe(false)

        // Empty reset -> wasLastCommitPrefixAppend() is false
        content.value = ''
        void state.parsedNodes.value
        expect(state.wasLastCommitPrefixAppend?.()).toBe(false)
      }
      finally {
        scope.stop()
      }
    })
  })

  describe('zero-alloc type-dispatched node comparator & cache bounds', () => {
    it('reuses unchanged complex markdown blocks and detects single-field mutations across node types', () => {
      const richMarkdown = [
        '# Heading One',
        '',
        'Paragraph with **bold**, _italic_, ~~strike~~, `code`, [link](https://example.com "Title"), and ![alt](https://example.com/img.png).',
        '',
        '1. Ordered item one',
        '   - Nested bullet',
        '2. Ordered item two',
        '',
        '> Blockquote paragraph',
        '',
        '| Left | Right |',
        '| :--- | ---: |',
        '| A | **B** |',
        '',
        '```ts',
        'const x = 1',
        '```',
        '',
        '$$',
        'E = mc^2',
        '$$',
        '',
        '---',
        '',
        'Tail paragraph',
      ].join('\n')

      const content = ref(richMarkdown)
      const { scope, state } = createParsingHarness({
        content,
        props: {
          parseOptions: {
            includeSourceMap: true,
            streamParse: false,
          },
        },
      })

      try {
        const first = state.parsedNodes.value
        expect(first.length).toBeGreaterThanOrEqual(8)

        content.value += ' continues here'
        const second = state.parsedNodes.value
        expect(second.length).toBe(first.length)

        // Every settled block before the tail must preserve exact === object identity
        for (let i = 0; i < first.length - 1; i++)
          expect(second[i], `block ${i} (${first[i]?.type})`).toBe(first[i])

        // Tail paragraph changed
        expect(second.at(-1)).not.toBe(first.at(-1))
        expect(second.at(-1)?.raw).toBe('Tail paragraph continues here')

        // Output matches fresh parse 100%
        const fresh = parseMarkdownToStructure(content.value, getMarkdown('rich-fresh'), {
          includeSourceMap: true,
          streamParse: false,
        })
        expect(second).toEqual(fresh)
      }
      finally {
        scope.stop()
      }
    })

    it('evicts oldest customHtmlTags MarkdownIt instances when exceeding LRU bound (16)', () => {
      const content = ref('hello')
      const { props, scope, state } = createParsingHarness({ content })

      try {
        const seen = new Map<string, unknown>()
        for (let i = 0; i < 20; i++) {
          const tag = `custom-tag-${i}`
          props.customHtmlTags = [tag]
          const md = state.mdBase.value
          seen.set(tag, md)
        }

        // First tag was evicted after 20 unique tag sets (> 16), so revisiting it creates a new instance
        props.customHtmlTags = ['custom-tag-0']
        expect(state.mdBase.value).not.toBe(seen.get('custom-tag-0'))

        // Most recent tag is still cached
        props.customHtmlTags = ['custom-tag-19']
        expect(state.mdBase.value).toBe(seen.get('custom-tag-19'))
      }
      finally {
        scope.stop()
      }
    })
  })
})
