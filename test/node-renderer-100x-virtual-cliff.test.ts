/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { removeCustomComponents, setCustomComponents } from '../src/utils/nodeComponents'
import { flushAll } from './setup/flush-all'

function createParagraph(index: number, text = `Paragraph ${index}`) {
  return {
    type: 'paragraph',
    raw: text,
    children: [
      {
        type: 'text',
        content: text,
        raw: text,
      },
    ],
  } as any
}

function setupState(wrapper: any) {
  return (wrapper.vm as any).$?.setupState as any
}

function installBrowserResizeObserverPlatform() {
  const frames: FrameRequestCallback[] = []
  const observedElements = new Set<Element>()
  let observeCalls = 0
  let disconnectCalls = 0
  let activeCallback: ResizeObserverCallback | null = null

  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) {
      activeCallback = callback
    }

    observe(element: Element) {
      observeCalls += 1
      observedElements.add(element)
    }

    unobserve(element: Element) {
      observedElements.delete(element)
    }

    disconnect() {
      disconnectCalls += 1
      observedElements.clear()
    }
  })

  return {
    frames,
    observedElements,
    get observeCalls() { return observeCalls },
    get disconnectCalls() { return disconnectCalls },
    emitEntries(entries: Array<Partial<ResizeObserverEntry>>) {
      activeCallback?.(entries as ResizeObserverEntry[], {} as ResizeObserver)
    },
    flushFrames() {
      const pending = frames.splice(0)
      for (const callback of pending)
        callback(performance.now())
    },
  }
}

async function withProductionEnv<T>(run: () => Promise<T>): Promise<T> {
  const previousNodeEnv = process.env.NODE_ENV
  const previousVitest = process.env.VITEST
  process.env.NODE_ENV = 'production'
  delete process.env.VITEST
  try {
    return await run()
  }
  finally {
    if (previousNodeEnv === undefined)
      delete process.env.NODE_ENV
    else
      process.env.NODE_ENV = previousNodeEnv
    if (previousVitest !== undefined)
      process.env.VITEST = previousVitest
  }
}

describe('node renderer 100x virtualization cliff & memoization', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    removeCustomComponents('cliff-custom-tag')
  })

  it('reads borderBoxSize and contentRect from ResizeObserverEntry with zero offsetHeight reflows', async () => {
    await withProductionEnv(async () => {
      const platform = installBrowserResizeObserverPlatform()
      const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(999)

      const NodeRenderer = (await import('../src/components/NodeRenderer')).default
      const wrapper = mount(NodeRenderer, {
        props: {
          nodes: Array.from({ length: 6 }, (_, i) => createParagraph(i)),
          maxLiveNodes: 4,
          liveNodeBuffer: 2,
          fade: false,
          viewportPriority: false,
        },
      })

      await flushAll()
      platform.flushFrames()

      // Browser mode with active ResizeObserver must not trigger microtask offsetHeight reads
      expect(platform.observeCalls).toBeGreaterThan(0)
      expect(offsetHeightSpy).not.toHaveBeenCalled()

      const state = setupState(wrapper)
      const liveStart = state.liveRange.start as number
      const el0 = wrapper.get(`.node-slot[data-node-index="${liveStart}"] .node-content`).element as HTMLElement
      const el1 = wrapper.get(`.node-slot[data-node-index="${liveStart + 1}"] .node-content`).element as HTMLElement

      platform.emitEntries([
        {
          target: el0,
          borderBoxSize: [{ blockSize: 54, inlineSize: 640 } as ResizeObserverSize],
          contentRect: { height: 48, width: 640 } as DOMRectReadOnly,
        },
        {
          target: el1,
          borderBoxSize: [] as unknown as ReadonlyArray<ResizeObserverSize>,
          contentRect: { height: 72, width: 640 } as DOMRectReadOnly,
        },
      ])
      platform.flushFrames()

      expect(offsetHeightSpy).not.toHaveBeenCalled()
      expect(state.getFallbackNodeHeight(liveStart)).toBe(54)
      expect(state.getFallbackNodeHeight(liveStart + 1)).toBe(72)

      // Only fall back to offsetHeight when ResizeObserverEntry has no positive height
      platform.emitEntries([
        {
          target: el0,
          borderBoxSize: [{ blockSize: 0, inlineSize: 640 } as ResizeObserverSize],
          contentRect: { height: 0, width: 640 } as DOMRectReadOnly,
        },
      ])
      platform.flushFrames()

      expect(offsetHeightSpy).toHaveBeenCalled()
      expect(state.getFallbackNodeHeight(liveStart)).toBe(999)

      wrapper.unmount()
      expect(platform.disconnectCalls).toBeGreaterThan(0)
    })
  })

  it('keeps zero ResizeObserver calls below maxLiveNodes and zero forced reflows when crossing the virtualization cliff', async () => {
    await withProductionEnv(async () => {
      const platform = installBrowserResizeObserverPlatform()
      const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(60)

      const NodeRenderer = (await import('../src/components/NodeRenderer')).default
      const makeContent = (count: number) =>
        Array.from({ length: count }, (_, i) => `Paragraph ${i}`).join('\n\n')

      const wrapper = mount(NodeRenderer, {
        props: {
          content: makeContent(5),
          maxLiveNodes: 6,
          liveNodeBuffer: 2,
          fade: false,
          smoothStreaming: false,
          batchRendering: false,
          viewportPriority: false,
        },
      })

      await flushAll()
      platform.flushFrames()

      // Guardrail #2: below maxLiveNodes, ResizeObserver must not observe any node
      expect(wrapper.classes()).not.toContain('virtualized')
      expect(platform.observeCalls).toBe(0)
      expect(offsetHeightSpy).not.toHaveBeenCalled()

      // Cross maxLiveNodes (6 -> 7): virtualization turns on with zero offsetHeight forced reflows
      await wrapper.setProps({ content: makeContent(7) })
      await flushAll()
      platform.flushFrames()

      expect(wrapper.classes()).toEqual(['markstream-vue', 'markdown-renderer', 'virtualized'])
      expect(platform.observeCalls).toBeGreaterThan(0)
      expect(offsetHeightSpy).not.toHaveBeenCalled()

      // Emit ResizeObserverEntry heights post-layout and verify heights record cleanly
      const contentSlots = wrapper.findAll('.node-slot')
      const firstLiveIndex = Number(contentSlots[0].attributes('data-node-index'))
      const contentEls = wrapper.findAll('.node-content').map(n => n.element as HTMLElement)
      platform.emitEntries(contentEls.map(el => ({
        target: el,
        borderBoxSize: [{ blockSize: 42, inlineSize: 640 } as ResizeObserverSize],
      })))
      platform.flushFrames()

      expect(offsetHeightSpy).not.toHaveBeenCalled()
      const state = setupState(wrapper)
      expect(state.getFallbackNodeHeight(firstLiveIndex)).toBe(42)

      wrapper.unmount()
    })
  })

  it('reuses renderedItemsVirtual array reference when liveRange window is untouched by tail appends', async () => {
    const NodeRenderer = (await import('../src/components/NodeRenderer')).default
    const makeContent = (count: number) =>
      Array.from({ length: count }, (_, i) => `Paragraph ${i}`).join('\n\n')

    const wrapper = mount(NodeRenderer, {
      props: {
        content: makeContent(12),
        maxLiveNodes: 4,
        liveNodeBuffer: 1,
        fade: false,
        smoothStreaming: false,
        batchRendering: false,
        viewportPriority: false,
      },
    })

    await flushAll()
    const state = setupState(wrapper)
    // Pin window to the top so tail appends happen strictly outside liveRange
    state.focusIndex = 0
    state.updateLiveRange()
    await nextTick()

    const initialItems = state.renderedItems
    expect(Array.isArray(initialItems)).toBe(true)
    expect(initialItems.length).toBeLessThan(12)

    const windowStart = state.liveRange.start as number
    const windowEnd = state.liveRange.end as number
    expect(windowStart).toBe(0)
    expect(windowEnd).toBeLessThan(12)

    await wrapper.setProps({ content: `${makeContent(12)} extended tail` })
    await flushAll()

    // Window [0, windowEnd) did not change -> exact same renderedItems array identity reused
    expect(state.liveRange.start).toBe(0)
    expect(state.liveRange.end).toBe(windowEnd)
    expect(state.renderedItems).toBe(initialItems)

    // Now move liveRange to the bottom and extend the visible tail: prefix items keep === identity
    state.focusIndex = 11
    state.updateLiveRange()
    await nextTick()
    const bottomItemsBefore = state.renderedItems as any[]
    expect(bottomItemsBefore.length).toBeGreaterThan(1)

    await wrapper.setProps({ content: `${makeContent(12)} extended tail more` })
    await flushAll()

    const bottomItemsAfter = state.renderedItems as any[]
    expect(bottomItemsAfter).not.toBe(bottomItemsBefore)
    for (let i = 0; i < bottomItemsAfter.length - 1; i++)
      expect(bottomItemsAfter[i]).toBe(bottomItemsBefore[i])
    expect(bottomItemsAfter[bottomItemsAfter.length - 1]).not.toBe(bottomItemsBefore[bottomItemsBefore.length - 1])

    wrapper.unmount()
  })

  it('skips settled slot updates via v-memo while reacting to tail, dark mode, fade, and customId updates', async () => {
    const updatedIndices: string[] = []
    const NodeRenderer = (await import('../src/components/NodeRenderer')).default
    const wrapper = mount(NodeRenderer, {
      props: {
        content: 'Block 0\n\nBlock 1\n\nBlock 2 tail',
        final: false,
        fade: false,
        isDark: false,
        customId: 'memo-a',
        smoothStreaming: false,
        batchRendering: false,
        viewportPriority: false,
      },
      global: {
        stubs: { transition: false },
        mixins: [{
          updated() {
            if (this.$options.name === 'BaseTransition') {
              const idx = (this.$el as Element)?.closest('[data-node-index]')?.getAttribute('data-node-index')
              if (idx != null)
                updatedIndices.push(idx)
            }
          },
        }],
      },
    })

    await nextTick()
    const p0 = wrapper.get('[data-node-index="0"] p').element
    const p1 = wrapper.get('[data-node-index="1"] p').element
    updatedIndices.length = 0

    // Append to tail only -> settled blocks 0 and 1 must not update
    await wrapper.setProps({ content: 'Block 0\n\nBlock 1\n\nBlock 2 tail extended' })
    await nextTick()

    expect(wrapper.get('[data-node-index="0"] p').element).toBe(p0)
    expect(wrapper.get('[data-node-index="1"] p').element).toBe(p1)
    expect(wrapper.text()).toContain('Block 2 tail extended')
    expect(updatedIndices).toContain('2')
    expect(updatedIndices).not.toContain('0')
    expect(updatedIndices).not.toContain('1')

    // Reactive root/slot prop updates must still propagate through root and slot v-memo
    await wrapper.setProps({ isDark: true, customId: 'memo-b', fade: true })
    await nextTick()

    expect(wrapper.classes()).toContain('dark')
    expect(wrapper.attributes('data-custom-id')).toBe('memo-b')

    wrapper.unmount()
  })

  it('builds monomorphic plain nodeProps without getters while preserving custom tag mergeProps', async () => {
    const customId = 'cliff-custom-tag'
    setCustomComponents(customId, {
      thinking: defineComponent({
        props: ['node'],
        setup(props, { attrs, slots }) {
          return () => h('div', { 'class': ['thinking-box', attrs.class], 'data-tone': attrs.tone }, slots.default?.())
        },
      }),
    })

    const NodeRenderer = (await import('../src/components/NodeRenderer')).default
    const wrapper = mount(NodeRenderer, {
      props: {
        content: 'Plain paragraph\n\n- List item\n\n<thinking class="extra" tone="calm">Inner note</thinking>',
        customId,
        customHtmlTags: ['thinking'],
        isDark: true,
        fade: false,
        smoothStreaming: false,
        batchRendering: false,
        viewportPriority: false,
      },
    })

    await flushAll()
    const state = setupState(wrapper)
    const items = state.renderedItems as any[]
    expect(items.length).toBeGreaterThanOrEqual(3)

    // Verify renderedItem uses plain own data properties (no getters — V8 monomorphic shape)
    for (const item of items) {
      for (const propName of ['nodeProps', 'customNodeProps', 'fragmentNodeProps', 'minimalNodeProps']) {
        const desc = Object.getOwnPropertyDescriptor(item, propName)
        expect(desc?.get).toBeUndefined()
        expect(desc?.value).toBeTruthy()
      }
    }

    // Standard built-in paragraph nodeProps match expected bindings
    const paragraphItem = items.find(i => i.node.type === 'paragraph')
    expect(paragraphItem.nodeProps['custom-id']).toBe(customId)
    expect(paragraphItem.nodeProps['is-dark']).toBe(true)
    expect(typeof paragraphItem.nodeProps.onCopy).toBe('function')
    expect(typeof paragraphItem.nodeProps.onHandleArtifactClick).toBe('function')

    // Custom component preserves merged class and custom attributes
    const thinkingEl = wrapper.get('.thinking-box')
    expect(thinkingEl.classes()).toContain('extra')
    expect(thinkingEl.attributes('data-tone')).toBe('calm')
    expect(thinkingEl.text()).toContain('Inner note')

    wrapper.unmount()
  })

  it('throttles streaming tail idle timers across rapid appends and preserves stable CSS without content-visibility cliff', async () => {
    vi.useFakeTimers()
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout')
    const NodeRenderer = (await import('../src/components/NodeRenderer')).default

    const wrapper = mount(NodeRenderer, {
      props: {
        content: 'Start',
        final: false,
        fade: false,
        smoothStreaming: false,
        batchRendering: false,
        viewportPriority: false,
      },
    })
    await nextTick()
    setTimeoutSpy.mockClear()

    // 25 rapid appends within a single 1200ms idle window should schedule at most 1 idle timer
    let text = 'Start'
    for (let i = 0; i < 25; i++) {
      text += ` word${i}`
      await wrapper.setProps({ content: text })
      await nextTick()
    }

    const idleTimerCalls = setTimeoutSpy.mock.calls.filter(call => call[1] === 1200)
    expect(idleTimerCalls.length).toBe(1)

    // CSS keeps stable content-visibility across virtualization without breaking stable-layout contract
    const source = readFileSync('src/components/NodeRenderer/NodeRenderer.vue', 'utf8')
    expect(source).toContain(`.markdown-renderer.stable-layout {
  content-visibility: visible;
  contain-intrinsic-size: none;
}`)
    expect(source).not.toMatch(/\.markdown-renderer\s*\{[^}]*content-visibility:\s*auto/)

    wrapper.unmount()
  })

  it('attaches ResizeObserver at maxLiveNodes cliff without invalidating settled .node-slot v-memo', async () => {
    await withProductionEnv(async () => {
      const platform = installBrowserResizeObserverPlatform()
      const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
      const updatedIndices: string[] = []

      const NodeRenderer = (await import('../src/components/NodeRenderer')).default
      const makeContent = (count: number) =>
        Array.from({ length: count }, (_, i) => `Paragraph ${i}`).join('\n\n')

      const wrapper = mount(NodeRenderer, {
        props: {
          content: makeContent(5),
          maxLiveNodes: 6,
          liveNodeBuffer: 2,
          fade: false,
          smoothStreaming: false,
          batchRendering: false,
          viewportPriority: false,
        },
        global: {
          stubs: { transition: false },
          mixins: [{
            updated() {
              if (this.$options.name === 'BaseTransition') {
                const idx = (this.$el as Element)?.closest('[data-node-index]')?.getAttribute('data-node-index')
                if (idx != null)
                  updatedIndices.push(idx)
              }
            },
          }],
        },
      })

      await flushAll()
      platform.flushFrames()
      expect(platform.observeCalls).toBe(0)
      updatedIndices.length = 0

      // Cross maxLiveNodes (5 -> 7): virtualization turns on
      await wrapper.setProps({ content: makeContent(7) })
      await flushAll()
      platform.flushFrames()

      expect(wrapper.classes()).toContain('virtualized')
      expect(platform.observeCalls).toBeGreaterThan(0)
      expect(offsetHeightSpy).not.toHaveBeenCalled()
      // Settled live blocks 1..3 must NOT re-render through BaseTransition on the cliff
      expect(updatedIndices).not.toContain('1')
      expect(updatedIndices).not.toContain('2')
      expect(updatedIndices).not.toContain('3')

      wrapper.unmount()
    })
  })

  it('caches overflow-scroll ancestors in useViewportRoot without permanently caching null before overflow', async () => {
    await withProductionEnv(async () => {
      const { ref } = await import('vue')
      const { useViewportRoot } = await import('../src/components/NodeRenderer/composables/useViewportRoot')

      const frames: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        frames.push(cb)
        return frames.length
      })

      const scrollHost = document.createElement('div')
      scrollHost.style.overflowY = 'auto'
      const container = document.createElement('div')
      const slot = document.createElement('div')
      const content = document.createElement('div')
      slot.appendChild(content)
      container.appendChild(slot)
      scrollHost.appendChild(container)
      document.body.appendChild(scrollHost)

      let scrollHeight = 400
      vi.spyOn(scrollHost, 'clientHeight', 'get').mockReturnValue(400)
      vi.spyOn(scrollHost, 'scrollHeight', 'get').mockImplementation(() => scrollHeight)
      vi.spyOn(scrollHost, 'clientWidth', 'get').mockReturnValue(600)
      vi.spyOn(scrollHost, 'scrollWidth', 'get').mockReturnValue(600)

      const computedStyleSpy = vi.spyOn(window, 'getComputedStyle')
      const viewport = useViewportRoot(ref(container), { isClient: true })

      // Before overflow: returns null, caches ancestor styles
      expect(viewport.resolveViewportRoot(container)).toBeNull()
      const styleCallsAfterFirst = computedStyleSpy.mock.calls.length
      for (let i = 0; i < 20; i++)
        expect(viewport.resolveViewportRoot(content)).toBeNull()
      // Repeated queries from descendant content/slot must not re-walk getComputedStyle on ancestors
      expect(computedStyleSpy.mock.calls.length).toBeLessThanOrEqual(styleCallsAfterFirst + 2)

      // Next frame: content overflows -> must resolve scrollHost (never permanently cached null!)
      while (frames.length)
        frames.shift()!(performance.now())
      scrollHeight = 1200
      expect(viewport.resolveViewportRoot(content)).toBe(scrollHost)

      scrollHost.remove()
    })
  })

  it('ignores non-overflow inline style mutations and detects nested scrollers at arbitrary depth in useViewportRoot', async () => {
    await withProductionEnv(async () => {
      const { ref } = await import('vue')
      const { useViewportRoot } = await import('../src/components/NodeRenderer/composables/useViewportRoot')

      const frames: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        frames.push(cb)
        return frames.length
      })

      const outerScroll = document.createElement('div')
      outerScroll.style.overflowY = 'auto'
      const container = document.createElement('div')
      const slot = document.createElement('div')
      const content = document.createElement('div')
      const codeBlockContainer = document.createElement('div')
      const nestedScroller = document.createElement('div')
      const deepChild = document.createElement('div')

      nestedScroller.appendChild(deepChild)
      codeBlockContainer.appendChild(nestedScroller)
      content.appendChild(codeBlockContainer)
      slot.appendChild(content)
      container.appendChild(slot)
      outerScroll.appendChild(container)
      document.body.appendChild(outerScroll)

      vi.spyOn(outerScroll, 'clientHeight', 'get').mockReturnValue(400)
      vi.spyOn(outerScroll, 'scrollHeight', 'get').mockReturnValue(1200)
      vi.spyOn(outerScroll, 'clientWidth', 'get').mockReturnValue(600)
      vi.spyOn(outerScroll, 'scrollWidth', 'get').mockReturnValue(600)

      vi.spyOn(nestedScroller, 'clientHeight', 'get').mockReturnValue(200)
      vi.spyOn(nestedScroller, 'scrollHeight', 'get').mockReturnValue(600)
      vi.spyOn(nestedScroller, 'clientWidth', 'get').mockReturnValue(400)
      vi.spyOn(nestedScroller, 'scrollWidth', 'get').mockReturnValue(400)

      const computedStyleSpy = vi.spyOn(window, 'getComputedStyle')
      const viewport = useViewportRoot(ref(container), { isClient: true })

      // Initial resolve at depth 5 hits outerScroll
      expect(viewport.resolveViewportRoot(deepChild)).toBe(outerScroll)
      const callsAfterWarm = computedStyleSpy.mock.calls.length

      // Next frame: mutate height & CSS custom properties on codeBlockContainer (not overflow/overflowY)
      while (frames.length)
        frames.shift()!(performance.now())
      codeBlockContainer.style.height = '240px'
      codeBlockContainer.style.setProperty('--ms-code-bg', '#111')
      expect(viewport.resolveViewportRoot(deepChild)).toBe(outerScroll)
      expect(computedStyleSpy.mock.calls.length).toBe(callsAfterWarm)

      // Next frame: nestedScroller becomes overflow-y: auto -> detected immediately
      while (frames.length)
        frames.shift()!(performance.now())
      nestedScroller.style.overflowY = 'auto'
      expect(viewport.resolveViewportRoot(deepChild)).toBe(nestedScroller)

      outerScroll.remove()
    })
  })

  it('releases renderedItemsNonVirtual cache on entering virtualization and flushes pending RO heights before syncFocusToScroll', async () => {
    await withProductionEnv(async () => {
      const platform = installBrowserResizeObserverPlatform()
      const NodeRenderer = (await import('../src/components/NodeRenderer')).default
      const makeContent = (count: number) =>
        Array.from({ length: count }, (_, i) => `Paragraph ${i}`).join('\n\n')

      const wrapper = mount(NodeRenderer, {
        props: {
          content: makeContent(5),
          maxLiveNodes: 6,
          liveNodeBuffer: 2,
          fade: false,
          smoothStreaming: false,
          batchRendering: false,
          viewportPriority: false,
        },
      })

      await flushAll()
      platform.flushFrames()
      const state = setupState(wrapper)
      expect(state.renderedItemsNonVirtual.length).toBe(5)

      // Cross maxLiveNodes into virtualization -> renderedItemsNonVirtual released
      await wrapper.setProps({ content: makeContent(8) })
      await flushAll()
      expect(wrapper.classes()).toContain('virtualized')
      expect(state.renderedItemsNonVirtual.length).toBe(0)

      // Emit ResizeObserverEntry height (queued for rAF) and invoke syncFocusToScroll
      // BEFORE flushing frames: pending RO height must flush into Fenwick tree first!
      const liveStart = state.liveRange.start as number
      const el = wrapper.get(`.node-slot[data-node-index="${liveStart}"] .node-content`).element as HTMLElement
      platform.emitEntries([{
        target: el,
        borderBoxSize: [{ blockSize: 137, inlineSize: 640 } as ResizeObserverSize],
      }])

      state.syncFocusToScroll(true)
      expect(state.getFallbackNodeHeight(liveStart)).toBe(137)

      wrapper.unmount()
    })
  })

  it('skips getComputedStyle on built-in Markstream wrappers and ignores horizontal-only overflow in useViewportRoot', async () => {
    await withProductionEnv(async () => {
      const { ref } = await import('vue')
      const { useViewportRoot } = await import('../src/components/NodeRenderer/composables/useViewportRoot')

      const outerScroll = document.createElement('div')
      outerScroll.style.overflowY = 'auto'
      const container = document.createElement('div')
      const slot = document.createElement('div')
      slot.className = 'node-slot'
      const content = document.createElement('div')
      content.className = 'node-content'
      const tableWrapper = document.createElement('div')
      tableWrapper.className = 'table-node-wrapper'
      const table = document.createElement('table')
      const mathBlock = document.createElement('div')
      mathBlock.className = 'math-block'
      const horizontalOnlyBox = document.createElement('div')
      horizontalOnlyBox.style.overflowX = 'auto'
      horizontalOnlyBox.style.overflowY = 'auto'

      tableWrapper.appendChild(table)
      content.appendChild(tableWrapper)
      content.appendChild(mathBlock)
      content.appendChild(horizontalOnlyBox)
      slot.appendChild(content)
      container.appendChild(slot)
      outerScroll.appendChild(container)
      document.body.appendChild(outerScroll)

      vi.spyOn(outerScroll, 'clientHeight', 'get').mockReturnValue(400)
      vi.spyOn(outerScroll, 'scrollHeight', 'get').mockReturnValue(1200)
      vi.spyOn(horizontalOnlyBox, 'clientHeight', 'get').mockReturnValue(100)
      vi.spyOn(horizontalOnlyBox, 'scrollHeight', 'get').mockReturnValue(100)
      vi.spyOn(horizontalOnlyBox, 'clientWidth', 'get').mockReturnValue(200)
      vi.spyOn(horizontalOnlyBox, 'scrollWidth', 'get').mockReturnValue(900)

      const computedStyleSpy = vi.spyOn(window, 'getComputedStyle')
      const viewport = useViewportRoot(ref(container), { isClient: true })

      // Warm outer container once
      expect(viewport.resolveViewportRoot(container)).toBe(outerScroll)
      const callsAfterWarm = computedStyleSpy.mock.calls.length

      // Built-in wrappers (table, table-node-wrapper, math-block, node-content, node-slot) skip getComputedStyle
      expect(viewport.resolveViewportRoot(table)).toBe(outerScroll)
      expect(viewport.resolveViewportRoot(mathBlock)).toBe(outerScroll)
      expect(computedStyleSpy.mock.calls.length).toBe(callsAfterWarm)

      // Horizontal-only overflow must NOT capture viewport root (vertical overflow only)
      expect(viewport.resolveViewportRoot(horizontalOnlyBox)).toBe(outerScroll)

      outerScroll.remove()
    })
  })

  it('keeps pinnedNearBottom false when never scrolled at scrollTop=0 and reuses RO nodeHeights in getVirtualMetrics', async () => {
    await withProductionEnv(async () => {
      const platform = installBrowserResizeObserverPlatform()
      const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(999)
      const preCommitHooks = new Set<() => void>()

      const scrollHost = document.createElement('div')
      scrollHost.style.overflowY = 'auto'
      let scrollTop = 0
      let scrollHeight = 2000
      vi.spyOn(scrollHost, 'clientHeight', 'get').mockReturnValue(400)
      vi.spyOn(scrollHost, 'scrollHeight', 'get').mockImplementation(() => scrollHeight)
      vi.spyOn(scrollHost, 'scrollTop', 'get').mockImplementation(() => scrollTop)
      document.body.appendChild(scrollHost)

      const NodeRenderer = (await import('../src/components/NodeRenderer')).default
      const makeContent = (count: number) =>
        Array.from({ length: count }, (_, i) => `Paragraph ${i}`).join('\n\n')

      const wrapper = mount(NodeRenderer, {
        attachTo: scrollHost,
        props: {
          content: makeContent(4),
          maxLiveNodes: 6,
          liveNodeBuffer: 1,
          fade: false,
          smoothStreaming: false,
          batchRendering: false,
          viewportPriority: false,
        },
        global: {
          provide: {
            markstreamPreCommitReadHooks: preCommitHooks,
          },
        },
      })

      await flushAll()
      platform.flushFrames()
      expect(preCommitHooks.size).toBe(1)

      // Never scrolled (scrollTop === 0): pre-commit read must NOT pin to bottom
      for (const hook of preCommitHooks)
        hook()
      const state = setupState(wrapper)
      state.focusIndex = 0

      // Stream append & cross maxLiveNodes while still at scrollTop === 0
      await wrapper.setProps({ content: makeContent(8) })
      await flushAll()
      expect(wrapper.classes()).toContain('virtualized')
      expect(state.liveRange.start).toBe(0)

      // Record RO heights for all mounted live slots, then poll getVirtualMetrics(): 0 offsetHeight reads!
      const contentEls = wrapper.findAll('.node-content').map(n => n.element as HTMLElement)
      platform.emitEntries(contentEls.map(el => ({
        target: el,
        borderBoxSize: [{ blockSize: 48, inlineSize: 640 } as ResizeObserverSize],
      })))
      platform.flushFrames()
      offsetHeightSpy.mockClear()

      const metrics = (wrapper.vm as any).getVirtualMetrics()
      expect(metrics.visibleDomHeight).toBe(contentEls.length * 48)
      // At most 1 container-level offsetHeight read (0 per-slot/per-content reads!)
      expect(offsetHeightSpy.mock.calls.length).toBeLessThanOrEqual(1)

      // Now simulate scrolling to the bottom and running pre-commit read -> pins to bottom
      scrollTop = 1600
      scrollHeight = 2000
      scrollHost.dispatchEvent(new Event('scroll'))
      for (const hook of preCommitHooks)
        hook()

      await wrapper.setProps({ content: makeContent(12) })
      await flushAll()
      expect(state.focusIndex).toBe(11)

      wrapper.unmount()
      expect(preCommitHooks.size).toBe(0)
      scrollHost.remove()
    })
  })

  it('cancels pending scroll observation rAF and reuses getInitialScrollTop in useScrollListener', async () => {
    const { computed, ref } = await import('vue')
    const { useScrollListener } = await import('../src/components/NodeRenderer/composables/useScrollListener')

    const frames = new Map<number, FrameRequestCallback>()
    let nextId = 1
    const cancelFrame = vi.fn((id: number) => {
      frames.delete(id)
    })
    const requestFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++
      frames.set(id, cb)
      return id
    })

    const root = document.createElement('div')
    const scrollRootElement = ref<HTMLElement | null>(null)
    const scheduleFocusSync = vi.fn()
    const getScrollTop = vi.fn(() => 240)
    const getInitialScrollTop = vi.fn(() => 240)

    const listener = useScrollListener({
      isClient: true,
      virtualizationEnabled: computed(() => true),
      scrollRootElement,
      resolveScrollContainer: () => root,
      scheduleFocusSync,
      getScrollTop,
      getInitialScrollTop,
      requestFrame: requestFrame as any,
      cancelFrame: cancelFrame as any,
    })

    // setupScrollListener uses getInitialScrollTop without reading getScrollTop
    listener.setupScrollListener()
    expect(getInitialScrollTop).toHaveBeenCalledTimes(1)
    expect(getScrollTop).not.toHaveBeenCalled()

    // Scroll queues a per-frame observation rAF; cancelPendingScrollObservation cancels it
    root.dispatchEvent(new Event('scroll'))
    expect(frames.size).toBe(1)
    listener.cancelPendingScrollObservation()
    expect(cancelFrame).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(0)
    expect(scheduleFocusSync).not.toHaveBeenCalled()

    listener.cleanupScrollListener()
  })

  it('cancels stale frameClearRafId and warms scrollability on primeCleanFrame in useViewportRoot', async () => {
    await withProductionEnv(async () => {
      const { ref } = await import('vue')
      const { useViewportRoot } = await import('../src/components/NodeRenderer/composables/useViewportRoot')

      const frames = new Map<number, FrameRequestCallback>()
      let nextId = 1
      const cancelRaf = vi.fn((id: number) => {
        frames.delete(id)
      })
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      })
      vi.stubGlobal('cancelAnimationFrame', cancelRaf)

      const scrollHost = document.createElement('div')
      scrollHost.style.overflowY = 'auto'
      const container = document.createElement('div')
      const child = document.createElement('div')
      child.className = 'node-slot'
      container.appendChild(child)
      scrollHost.appendChild(container)
      document.body.appendChild(scrollHost)

      const scrollHeightSpy = vi.spyOn(scrollHost, 'scrollHeight', 'get').mockReturnValue(1200)
      vi.spyOn(scrollHost, 'clientHeight', 'get').mockReturnValue(400)

      const viewport = useViewportRoot(ref(container), { isClient: true })

      // Frame F-1 queues a frame-clear rAF
      expect(viewport.resolveViewportRoot(child)).toBe(scrollHost)
      expect(frames.size).toBe(1)
      const firstRafId = Array.from(frames.keys())[0]!

      // Frame F clean pre-commit prime cancels Frame F-1's stale clear rAF and warms scrollHost
      scrollHeightSpy.mockClear()
      viewport.primeCleanFrame()
      expect(cancelRaf).toHaveBeenCalledWith(firstRafId)
      expect(scrollHeightSpy).toHaveBeenCalledTimes(1)

      // Post-patch queries in Frame F reuse warmed scrollability with 0 extra scrollHeight reads
      expect(viewport.resolveViewportRoot(child)).toBe(scrollHost)
      expect(scrollHeightSpy).toHaveBeenCalledTimes(1)

      // Unmount disposal cancels the newly scheduled frame-clear rAF
      const secondRafId = Array.from(frames.keys())[0]!
      viewport.disposeViewportRoot()
      expect(cancelRaf).toHaveBeenCalledWith(secondRafId)
      expect(frames.size).toBe(0)

      scrollHost.remove()
    })
  })
})
