/**
 * @vitest-environment jsdom
 *
 * Regression/perf verification for the streaming coalescing changes:
 * - P4: parsedNodes.length / renderedCount watchers share ONE per-frame focus
 *   sync instead of three synchronous syncFocusToScroll calls per commit.
 * - P5: high-frequency scroll events read scrollTop once per frame instead of
 *   once per event.
 */
import type { NodeRendererProps } from '../src/types/node-renderer-props'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, effectScope, inject, onUpdated, reactive, ref } from 'vue'
import NodeRenderer from '../src/components/NodeRenderer'
import { useMarkdownParsing } from '../src/components/NodeRenderer/composables/useMarkdownParsing'
import { useSmoothStreamingBridge } from '../src/components/NodeRenderer/composables/useSmoothStreamingBridge'
import MarkdownRender from '../src/components/NodeRenderer/MarkdownRender'
import { flushAll } from './setup/flush-all'

function createParagraph(index: number) {
  return {
    type: 'paragraph',
    raw: `Paragraph ${index}`,
    children: [
      {
        type: 'text',
        content: `Paragraph ${index}`,
        raw: `Paragraph ${index}`,
      },
    ],
  } as any
}

function installFramePlatform() {
  const frames: FrameRequestCallback[] = []
  const scrollListeners = new Map<HTMLElement, EventListener>()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('ResizeObserver', class {
    constructor() {}
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640)
  const scrollTopSpy = vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockReturnValue(0)

  return {
    frames,
    scrollTopSpy,
    flushFrames() {
      const pending = frames.splice(0)
      for (const callback of pending)
        callback(performance.now())
    },
    installScrollRoot(root: HTMLElement) {
      root.addEventListener = vi.fn((type: string, listener: EventListener) => {
        if (type === 'scroll')
          scrollListeners.set(root, listener)
      }) as any
      root.removeEventListener = vi.fn() as any
    },
    dispatchScroll(root: HTMLElement, count: number) {
      const listener = scrollListeners.get(root)
      if (!listener)
        throw new Error('no scroll listener installed')
      for (let i = 0; i < count; i++)
        listener(new Event('scroll'))
    },
  }
}

describe('streaming coalescing perf guards', () => {
  let platform: ReturnType<typeof installFramePlatform>

  beforeEach(() => {
    platform = installFramePlatform()
  })

  afterEach(() => {
    // Drain every pending macrotask (batch-measure fallback timers, deferred
    // measurement timers, etc.) while the jsdom environment is still alive.
    // A timer firing after unstubAllGlobals/restoreAllMocks can tear the env
    // down mid-callback and crash the worker ("window is not defined" in
    // useBatchRenderingScheduler's window.setTimeout fallback).
    vi.useRealTimers()
    return new Promise<void>((resolve) => {
      setTimeout(resolve, 150)
    })
      .then(async () => {
        // one extra macrotask turn so chained setTimeout(0) callbacks also run
        await new Promise(r => setTimeout(r, 0))
        await new Promise(r => setTimeout(r, 0))
      })
      .finally(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
      })
  })

  it('p5: 120 scroll events in one frame cause one scrollTop observation', async () => {
    const NodeRenderer = (await import('../src/components/NodeRenderer')).default
    const scrollRoot = document.createElement('div')
    document.body.appendChild(scrollRoot)
    platform.installScrollRoot(scrollRoot)

    const wrapper = mount(NodeRenderer, {
      props: {
        nodes: [createParagraph(1), createParagraph(2), createParagraph(3)],
        viewportPriority: false,
        maxLiveNodes: 0,
        virtualScroll: {
          enabled: true,
          sessionKey: 'p5-scroll-coalesce',
          scrollRoot: () => scrollRoot,
          emitIntervalMs: 0,
        },
      },
    })
    await flushAll()
    platform.flushFrames()
    platform.scrollTopSpy.mockClear()

    // 120 scroll events before the next frame. With P5 the scrollTop read is
    // deferred to a single rAF observation, so no reads happen synchronously.
    platform.dispatchScroll(scrollRoot, 120)
    expect(platform.scrollTopSpy.mock.calls.length).toBe(0)

    platform.flushFrames()
    // One coalesced observation ran in the frame; its intrinsic reads are
    // resolveFocusSyncScheduleOptions (1) + syncFocusToScroll (1) = 2. Before
    // the change, 120 events each read scrollTop synchronously (120+ reads).
    console.log('P5 scrollTop reads after frame:', platform.scrollTopSpy.mock.calls.length)
    expect(platform.scrollTopSpy.mock.calls.length).toBeGreaterThan(0)
    expect(platform.scrollTopSpy.mock.calls.length).toBeLessThan(5)

    wrapper.unmount()
    scrollRoot.remove()
  })

  it('p4: focus sync after a streaming commit is deferred to one rAF', async () => {
    const NodeRenderer = (await import('../src/components/NodeRenderer')).default
    const scrollRoot = document.createElement('div')
    document.body.appendChild(scrollRoot)
    platform.installScrollRoot(scrollRoot)

    const wrapper = mount(NodeRenderer, {
      props: {
        nodes: [createParagraph(1), createParagraph(2), createParagraph(3)],
        viewportPriority: false,
        maxLiveNodes: 0,
        virtualScroll: {
          enabled: true,
          sessionKey: 'p4-focus-dedupe',
          scrollRoot: () => scrollRoot,
          emitIntervalMs: 0,
        },
      },
    })
    await flushAll()
    platform.flushFrames()
    platform.scrollTopSpy.mockClear()

    // Streaming commit: parsedNodes.length and renderedCount watchers fire.
    await wrapper.setProps({ nodes: [createParagraph(1), createParagraph(2), createParagraph(3), createParagraph(4)] })
    await flushAll()

    // The commit's focus sync must be coalesced into a single rAF (deferred),
    // not run synchronously three times.
    expect(platform.scrollTopSpy.mock.calls.length).toBe(0)
    expect(platform.frames.length).toBeGreaterThanOrEqual(1)

    platform.flushFrames()
    wrapper.unmount()
    scrollRoot.remove()
  })

  it('flushes immediately and clears pending rAF/timers when final flips true with unchanged content', () => {
    const content = ref('')
    const final = ref(false)
    const smooth = ref(false)
    const props = reactive({} as NodeRendererProps)
    const scope = effectScope()
    const state = scope.run(() => useMarkdownParsing(props, {
      instanceMsgId: 'r3-final-unchanged-content',
      renderContent: computed(() => content.value),
      effectiveFinal: computed(() => final.value),
      smoothStreamingEnabled: computed(() => smooth.value),
      debugPerformanceEnabled: computed(() => false),
      frameCoalescing: true,
      logPerf: vi.fn(),
    }))!

    try {
      // Leading token flushes synchronously and arms 1 rAF
      content.value = 'Leading paragraph'
      expect(state.parsedNodes.value[0]?.raw).toBe('Leading paragraph')
      expect(platform.frames.length).toBe(1)

      // Intra-frame burst coalesces without parsing
      content.value += ' plus pending burst'
      expect(state.parsedNodes.value[0]?.raw).toBe('Leading paragraph')

      // Flipping final=true with unchanged content flushes synchronously and cancels rAF
      final.value = true
      expect(state.parsedNodes.value[0]?.raw).toBe('Leading paragraph plus pending burst')
      expect(globalThis.cancelAnimationFrame).toHaveBeenCalled()

      // Flipping back to streaming and settling with no pending burst, then final=true cancels idle rAF
      ;(globalThis.cancelAnimationFrame as ReturnType<typeof vi.fn>).mockClear()
      final.value = false
      content.value += ' second wave'
      expect(state.parsedNodes.value[0]?.raw).toBe('Leading paragraph plus pending burst second wave')
      final.value = true
      expect(globalThis.cancelAnimationFrame).toHaveBeenCalledTimes(1)
    }
    finally {
      scope.stop()
    }
  })

  it('preserves pre-mount smoothStreamingEligible bridge seeding and non-eligible fast path after watcher split', async () => {
    let bridgeRef: ReturnType<typeof useSmoothStreamingBridge> | undefined
    const Host = defineComponent({
      props: {
        content: { type: String, default: '' },
        final: { type: Boolean, default: undefined },
        maxLiveNodes: { type: Number, default: 0 },
        smoothStreaming: { type: [Boolean, String] as any, default: 'auto' },
      },
      setup(props) {
        bridgeRef = useSmoothStreamingBridge(props as unknown as NodeRendererProps, {
          isClient: true,
        })
        return { bridge: bridgeRef }
      },
      template: '<div>{{ bridge.renderContent.value }}</div>',
    })

    // 1. Eligible (maxLiveNodes=0): initial static content is seeded before mount so
    //    mount transition reveals full initial content immediately without pacing from "".
    const eligibleWrapper = mount(Host, {
      props: {
        content: 'Initial static content that must not re-pace after mount.',
        maxLiveNodes: 0,
      },
    })
    expect(bridgeRef?.smoothStreamingEligible.value).toBe(true)
    expect(bridgeRef?.renderContent.value).toBe('Initial static content that must not re-pace after mount.')
    await flushAll()
    expect(bridgeRef?.renderContent.value).toBe('Initial static content that must not re-pace after mount.')
    eligibleWrapper.unmount()

    // 2. Non-eligible (maxLiveNodes=220, smoothStreaming=false): props.content updates
    //    pass through directly and final transition updates effectiveFinal immediately.
    const fastWrapper = mount(Host, {
      props: {
        content: 'Chunk 1',
        final: false,
        maxLiveNodes: 220,
        smoothStreaming: false,
      },
    })
    expect(bridgeRef?.smoothStreamingEligible.value).toBe(false)
    expect(bridgeRef?.renderContent.value).toBe('Chunk 1')
    expect(bridgeRef?.effectiveFinal.value).toBe(false)

    await fastWrapper.setProps({ content: 'Chunk 1 + Chunk 2' })
    expect(bridgeRef?.renderContent.value).toBe('Chunk 1 + Chunk 2')

    await fastWrapper.setProps({ final: true })
    expect(bridgeRef?.effectiveFinal.value).toBe(true)
    fastWrapper.unmount()
  })

  it('coalesces intra-frame content bursts in MarkdownRender shell, invokes pre-commit hooks before commit, and detects in-place attrs mutations', async () => {
    const order: string[] = []
    let registeredPreCommitHook = false
    let innerNodeRendererUpdates = 0

    const HookProbe = defineComponent({
      name: 'HookProbe',
      props: {
        node: { type: Object, required: true },
      },
      setup(props) {
        const hooks = inject<Set<() => void> | undefined>('markstreamPreCommitReadHooks', undefined)
        const externalCoalesce = inject<{ isActive: () => boolean } | undefined>('markstreamExternalFrameCoalesced', undefined)
        expect(externalCoalesce?.isActive()).toBe(true)
        if (hooks && !registeredPreCommitHook) {
          registeredPreCommitHook = true
          hooks.add(() => {
            order.push(`pre-commit:${String((props.node as { raw?: string }).raw ?? '')}`)
          })
        }
        onUpdated(() => {
          innerNodeRendererUpdates += 1
          order.push(`updated:${String((props.node as { raw?: string }).raw ?? '')}`)
        })
        return () => null
      },
    })

    const { setCustomComponents, removeCustomComponents } = await import('../src/utils/nodeComponents')
    const customId = `shell-r4-${Math.random().toString(36).slice(2)}`
    setCustomComponents(customId, { paragraph: HookProbe })

    try {
      const shellWrapper = mount(MarkdownRender, {
        props: {
          content: '',
          final: false,
          isDark: false,
          customId,
        } as any,
        global: {
          provide: {
            markstreamForceShellCoalescing: true,
          },
        },
      })
      await flushAll()

      // Leading token from idle flushes synchronously (0ms) and arms 1 rAF
      await shellWrapper.setProps({ content: 'Token1' })
      expect(shellWrapper.findComponent(NodeRenderer).props('content')).toBe('Token1')
      expect(platform.frames.length).toBeGreaterThanOrEqual(1)

      const updatesAfterLead = innerNodeRendererUpdates
      // 40 intra-frame token bursts coalesce inside MarkdownRender shell (cached lastVNode: n1 === n2!)
      for (let i = 2; i <= 41; i++)
        await shellWrapper.setProps({ content: `Token1 ${'x'.repeat(i)}` })

      // Inner NodeRenderer still holds 'Token1' and performed ZERO intra-frame updates
      expect(shellWrapper.findComponent(NodeRenderer).props('content')).toBe('Token1')
      expect(innerNodeRendererUpdates).toBe(updatesAfterLead)

      // Next rAF fires: pre-commit read hook runs BEFORE NodeRenderer receives new content
      order.length = 0
      platform.flushFrames()
      await flushAll()
      const expectedAfterFrame = `Token1 ${'x'.repeat(41)}`
      expect(shellWrapper.findComponent(NodeRenderer).props('content')).toBe(expectedAfterFrame)
      expect(order[0]).toBe('pre-commit:Token1')
      expect(order.includes(`updated:${expectedAfterFrame}`)).toBe(true)

      // Verifier #69 #1: in-place ctx.attrs mutation (`isDark: true`) with unchanged content must NOT return stale lastVNode
      await shellWrapper.setProps({ isDark: true } as any)
      expect(shellWrapper.findComponent(NodeRenderer).props('isDark')).toBe(true)

      // Pending intra-frame burst + `final: true` with unchanged content flushes synchronously & cancels rAF
      await shellWrapper.setProps({ content: `${expectedAfterFrame} tail` })
      expect(shellWrapper.findComponent(NodeRenderer).props('content')).toBe(expectedAfterFrame)
      ;(globalThis.cancelAnimationFrame as ReturnType<typeof vi.fn>).mockClear()
      await shellWrapper.setProps({ final: true } as any)
      expect(shellWrapper.findComponent(NodeRenderer).props('content')).toBe(`${expectedAfterFrame} tail`)
      expect(shellWrapper.findComponent(NodeRenderer).props('final')).toBe(true)
      expect(globalThis.cancelAnimationFrame).toHaveBeenCalled()

      // MarkstreamRendererHandle methods are exposed and delegate to inner NodeRenderer
      const vm = shellWrapper.vm as any
      expect(typeof vm.getVirtualMetrics).toBe('function')
      expect(typeof vm.captureVirtualState).toBe('function')
      expect(typeof vm.restoreVirtualState).toBe('function')
      expect(typeof vm.forceMeasure).toBe('function')
      expect(typeof vm.settle).toBe('function')
      expect(typeof vm.scrollToNode).toBe('function')
      expect(vm.getVirtualMetrics().nodeCount).toBeGreaterThanOrEqual(1)

      shellWrapper.unmount()
    }
    finally {
      removeCustomComponents(customId)
    }
  })

  it('omits content prop for :nodes-only MarkdownRender consumers (Verifier #69 #1)', async () => {
    const wrapper = mount(MarkdownRender, {
      props: {
        nodes: [createParagraph(1), createParagraph(2)],
      } as any,
    })
    await flushAll()

    const inner = wrapper.findComponent(NodeRenderer)
    const rawVNodeProps = (inner.vm.$ as any).vnode?.props ?? {}
    expect(Object.prototype.hasOwnProperty.call(rawVNodeProps, 'content')).toBe(false)
    expect(wrapper.text()).toContain('Paragraph 1')
    expect(wrapper.text()).toContain('Paragraph 2')

    wrapper.unmount()
  })

  it('handles kebab-case rawProps (:is-dark, :max-live-nodes, :parse-options) and slots on the plain-vnode.props fast path (Verifier #81 #1)', async () => {
    const content = ref('')
    const isDark = ref(false)
    const maxLiveNodes = ref(220)
    const parseOptions = reactive<{ final?: boolean }>({ final: false })

    const Host = defineComponent({
      components: { MarkdownRender },
      setup() {
        return { content, isDark, maxLiveNodes, parseOptions }
      },
      template: '<MarkdownRender :content="content" :is-dark="isDark" :max-live-nodes="maxLiveNodes" :parse-options="parseOptions" />',
    })

    const wrapper = mount(Host, {
      global: {
        provide: {
          markstreamForceShellCoalescing: true,
        },
      },
    })
    await flushAll()

    // Leading token flushes synchronously & arms 1 rAF
    content.value = 'Lead'
    await flushAll()
    expect(wrapper.findComponent(NodeRenderer).props('content')).toBe('Lead')
    expect(wrapper.findComponent(NodeRenderer).props('isDark')).toBe(false)

    // Intra-frame burst coalesces via plain vnode.props fast path
    content.value = 'Lead + burst 1'
    await flushAll()
    content.value = 'Lead + burst 2'
    await flushAll()
    expect(wrapper.findComponent(NodeRenderer).props('content')).toBe('Lead')

    // Kebab-case :is-dark flip breaks out of plain rawProps fast path immediately
    isDark.value = true
    await flushAll()
    expect(wrapper.findComponent(NodeRenderer).props('isDark')).toBe(true)

    // Kebab-case :max-live-nodes="0" triggers smooth-streaming bypass & flushes immediately
    maxLiveNodes.value = 0
    await flushAll()
    expect(wrapper.findComponent(NodeRenderer).props('content')).toBe('Lead + burst 2')

    // Return to coalescing mode (maxLiveNodes=220), burst, then mutate parseOptions.final = true in place
    maxLiveNodes.value = 220
    await flushAll()
    content.value = 'Lead + burst 2 + frame 2'
    await flushAll()
    content.value = 'Lead + burst 2 + frame 2 + pending'
    await flushAll()
    expect(wrapper.findComponent(NodeRenderer).props('content')).toBe('Lead + burst 2 + frame 2')

    parseOptions.final = true
    content.value = 'Lead + burst 2 + frame 2 + pending!'
    await flushAll()
    expect(wrapper.findComponent(NodeRenderer).props('content')).toBe('Lead + burst 2 + frame 2 + pending!')

    wrapper.unmount()
  })
})
