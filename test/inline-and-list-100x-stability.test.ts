/**
 * @vitest-environment jsdom
 */

import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, onUpdated, ref } from 'vue'
import CodeBlockNode from '../src/components/CodeBlockNode/CodeBlockNode.vue'
import { resetCodeBlockRuntimeReadyForTest } from '../src/components/CodeBlockNode/runtime'
import * as streamDiffs from '../src/components/CodeBlockNode/streamDiffs'
import InlineCodeNode from '../src/components/InlineCodeNode/InlineCodeNode.vue'
import NodeRenderer from '../src/components/NodeRenderer'
import ParagraphNode from '../src/components/ParagraphNode/ParagraphNode.vue'
import TableNode from '../src/components/TableNode/TableNode.vue'
import TextNode from '../src/components/TextNode/TextNode.vue'
import { ListNode } from '../src/exports'
import { removeCustomComponents, setCustomComponents } from '../src/utils/nodeComponents'
import {
  getCachedSelection,
  hasActiveSelection,
  hasSelectionRange,
  resetSelectionStateForTest,
} from '../src/utils/selectionState'
import { flushAll } from './setup/flush-all'

describe('100x inline, list, table, and code-block stability', () => {
  afterEach(() => {
    resetSelectionStateForTest()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    document.body.innerHTML = ''
  })

  describe('selectionState O(1) per-microtask guard (Guardrail #4)', () => {
    it('caches Selection and evaluates range/collapse state at most once per microtask turn', async () => {
      let rangeCountReads = 0
      let isCollapsedReads = 0
      let rangeCountValue = 0
      let isCollapsedValue = true

      const fakeSelection = {
        get rangeCount() {
          rangeCountReads++
          return rangeCountValue
        },
        get isCollapsed() {
          isCollapsedReads++
          return isCollapsedValue
        },
      } as unknown as Selection

      const getSelectionSpy = vi.spyOn(document, 'getSelection').mockReturnValue(fakeSelection)

      // Many calls in the same microtask turn only read once.
      for (let i = 0; i < 50; i++) {
        expect(hasActiveSelection()).toBe(false)
        expect(hasSelectionRange()).toBe(false)
      }
      expect(getSelectionSpy).toHaveBeenCalledTimes(1)
      expect(rangeCountReads).toBe(1)
      expect(isCollapsedReads).toBe(0)

      // Next microtask resets memo without needing a selectionchange event.
      await Promise.resolve()
      rangeCountValue = 1
      isCollapsedValue = false

      expect(hasActiveSelection()).toBe(true)
      expect(hasActiveSelection()).toBe(true)
      expect(hasSelectionRange()).toBe(true)
      expect(getSelectionSpy).toHaveBeenCalledTimes(1)
      expect(rangeCountReads).toBe(2)
      expect(isCollapsedReads).toBe(1)

      // `selectionchange` invalidates immediately even within the same microtask.
      rangeCountValue = 0
      isCollapsedValue = true
      document.dispatchEvent(new Event('selectionchange'))
      expect(hasActiveSelection()).toBe(false)
      expect(rangeCountReads).toBe(3)
    })

    it('is SSR-safe when document is undefined', () => {
      vi.stubGlobal('document', undefined)
      expect(hasActiveSelection()).toBe(false)
      expect(hasSelectionRange()).toBe(false)
      expect(getCachedSelection()).toBeNull()
    })

    it('has zero async selectionchange race after synchronous addRange() on streaming TextNode', async () => {
      const wrapper = mount(NodeRenderer, {
        props: {
          content: 'alpha',
          typewriter: true,
          smoothStreaming: false,
          batchRendering: false,
          viewportPriority: false,
          deferNodesUntilVisible: false,
          maxLiveNodes: 0,
          parseCoalesceMs: 0,
        },
        attachTo: document.body,
      })
      try {
        await flushAll()
        await wrapper.setProps({ content: 'alpha beta' })
        await flushAll()

        const delta = wrapper.get('.text-node-stream-delta')
        const deltaText = delta.element.firstChild as Text
        const sel = document.getSelection()!
        const range = document.createRange()
        range.setStart(deltaText, 0)
        range.setEnd(deltaText, 4)
        sel.removeAllRanges()
        sel.addRange(range)
        const selectedBefore = sel.toString()
        expect(selectedBefore.length).toBeGreaterThan(0)
        // Deliberately do NOT dispatch `selectionchange` before streaming continues.

        await wrapper.setProps({ content: 'alpha beta gamma' })
        await flushAll()

        expect(deltaText.isConnected).toBe(true)
        expect(document.getSelection()?.toString()).toBe(selectedBefore)
        expect(wrapper.get('.text-node').element.textContent).toBe('alpha beta')

        sel.removeAllRanges()
        document.dispatchEvent(new Event('selectionchange'))
        await flushAll()
        expect(wrapper.get('.text-node').element.textContent).toBe('alpha beta gamma')
      }
      finally {
        wrapper.unmount()
      }
    })
  })

  describe('inlineCodeNode lazy streaming mode & Guardrail #3 DOM parity', () => {
    it('renders inner <span> on cold final:true when fade is enabled and matches streamed outerHTML', async () => {
      const coldWrapper = mount(InlineCodeNode, {
        props: {
          node: { type: 'inline_code', code: 'const x = 1', raw: '`const x = 1`' },
        },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: ref(true),
          },
        },
      })

      const streamedFinal = ref(false)
      const streamedWrapper = mount(InlineCodeNode, {
        props: {
          node: { type: 'inline_code', code: 'const x', raw: '`const x`' },
        },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: streamedFinal,
          },
        },
      })

      try {
        await flushAll()
        expect(coldWrapper.find('code.inline-code > span').exists()).toBe(true)
        expect(coldWrapper.get('code.inline-code > span').text()).toBe('const x = 1')

        await streamedWrapper.setProps({
          node: { type: 'inline_code', code: 'const x = 1', raw: '`const x = 1`' },
        })
        await flushAll()
        streamedFinal.value = true
        await flushAll()

        expect(coldWrapper.element.outerHTML).toBe(streamedWrapper.element.outerHTML)
      }
      finally {
        coldWrapper.unmount()
        streamedWrapper.unmount()
      }
    })

    it('renders bare text when fade is false and omits empty <span> when code is empty', async () => {
      const noFade = mount(InlineCodeNode, {
        props: {
          node: { type: 'inline_code', code: 'bare', raw: '`bare`' },
        },
        attrs: { fade: false },
        global: {
          provide: {
            markstreamTextFinal: ref(true),
          },
        },
      })
      const emptyCold = mount(InlineCodeNode, {
        props: {
          node: { type: 'inline_code', code: '', raw: '``' },
        },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: ref(true),
          },
        },
      })

      try {
        expect(noFade.find('span').exists()).toBe(false)
        expect(noFade.element.tagName).toBe('CODE')
        expect(noFade.text()).toBe('bare')
        expect(emptyCold.find('span').exists()).toBe(false)
        expect(emptyCold.element.children).toHaveLength(0)
        expect(emptyCold.text()).toBe('')
      }
      finally {
        noFade.unmount()
        emptyCold.unmount()
      }
    })

    it('promotes lazily from cold final:true to streaming fade if final becomes false', async () => {
      const textFinal = ref(true)
      const wrapper = mount(InlineCodeNode, {
        props: {
          node: { type: 'inline_code', code: 'foo', raw: '`foo`' },
        },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: textFinal,
          },
        },
      })

      try {
        expect(wrapper.find('code.inline-code > span').exists()).toBe(true)
        expect(wrapper.get('code.inline-code > span').text()).toBe('foo')
        textFinal.value = false
        await flushAll()
        await wrapper.setProps({
          node: { type: 'inline_code', code: 'foobar', raw: '`foobar`' },
        })
        await flushAll()

        expect(wrapper.get('.inline-code-stream-delta').text()).toBe('bar')
        expect(wrapper.text()).toBe('foobar')
      }
      finally {
        wrapper.unmount()
      }
    })
  })

  describe('paragraphNode zero-alloc signatures & fallthrough attrs', () => {
    it('preserves fallthrough attrs on <p> and reuses stable children across streaming commits', async () => {
      const wrapper = mount(ParagraphNode, {
        props: {
          node: {
            type: 'paragraph',
            raw: 'prefix `code` tail1',
            children: [
              { type: 'text', raw: 'prefix ', content: 'prefix ' },
              { type: 'inline_code', raw: '`code`', code: 'code' },
              { type: 'text', raw: ' tail1', content: ' tail1' },
            ],
          },
          indexKey: 'p-0',
        },
        attrs: {
          'typewriter': true,
          'fade': true,
          'is-dark': false,
        },
      })

      try {
        const p = wrapper.get('p.paragraph-node')
        expect(p.attributes('typewriter')).toBe('true')
        expect(p.attributes('fade')).toBe('true')
        expect(p.attributes('is-dark')).toBe('false')

        const initialText = wrapper.findAllComponents(TextNode)[0]!
        const initialCode = wrapper.getComponent(InlineCodeNode)
        const initialTextNodeProp = initialText.props('node')
        const initialCodeNodeProp = initialCode.props('node')

        await wrapper.setProps({
          node: {
            type: 'paragraph',
            raw: 'prefix `code` tail12',
            children: [
              { type: 'text', raw: 'prefix ', content: 'prefix ' },
              { type: 'inline_code', raw: '`code`', code: 'code' },
              { type: 'text', raw: ' tail12', content: ' tail12' },
            ],
          },
        })

        expect(wrapper.findAllComponents(TextNode)[0]!.props('node')).toBe(initialTextNodeProp)
        expect(wrapper.getComponent(InlineCodeNode).props('node')).toBe(initialCodeNodeProp)
        expect(wrapper.text()).toBe('prefix code tail12')
      }
      finally {
        wrapper.unmount()
      }
    })
  })

  describe('listNode & TableNode settled v-memo stability', () => {
    it('skips diffing settled ListNode items while preserving DOM identity and reactive prop updates', async () => {
      const customId = 'list-memo-stability-test'
      const updatedKeys: string[] = []

      const ProbeItem = defineComponent({
        props: ['node', 'indexKey', 'isDark', 'value'],
        emits: ['copy'],
        setup(props, { emit }) {
          onUpdated(() => {
            updatedKeys.push(String(props.indexKey))
          })
          return () => h('li', {
            'class': 'probe-li',
            'data-dark': String(props.isDark),
            'data-value': props.value == null ? '' : String(props.value),
            'onClick': () => emit('copy', props.node.raw),
          }, props.node.raw)
        },
      })

      setCustomComponents(customId, { list_item: ProbeItem as any })
      const settled0 = { type: 'list_item' as const, raw: 'item 0', children: [] }
      const settled1 = { type: 'list_item' as const, raw: 'item 1', children: [] }
      const tail2 = { type: 'list_item' as const, raw: 'item 2', children: [] }

      const wrapper = mount(ListNode, {
        props: {
          node: {
            type: 'list',
            ordered: true,
            start: 1,
            raw: '1. item 0\n2. item 1\n3. item 2',
            items: [settled0, settled1, tail2],
          },
          customId,
          indexKey: 'list-0',
          isDark: false,
        },
      })

      try {
        const liBefore = wrapper.findAll('li').map(w => w.element)
        updatedKeys.length = 0

        // Grow list while keeping settled0 and settled1 identical (===).
        await wrapper.setProps({
          node: {
            type: 'list',
            ordered: true,
            start: 1,
            raw: '1. item 0\n2. item 1\n3. item 2 updated\n4. item 3',
            items: [
              settled0,
              settled1,
              { type: 'list_item', raw: 'item 2 updated', children: [] },
              { type: 'list_item', raw: 'item 3', children: [] },
            ],
          },
        })
        await nextTick()

        const liAfter = wrapper.findAll('li').map(w => w.element)
        expect(liAfter[0]).toBe(liBefore[0])
        expect(liAfter[1]).toBe(liBefore[1])
        expect(liAfter[2]).toBe(liBefore[2])
        expect(updatedKeys).toEqual(['list-0-2'])

        // Hoisted copy handler still emits upward.
        await wrapper.findAll('li')[0]!.trigger('click')
        expect(wrapper.emitted('copy')).toEqual([['item 0']])

        // Changing a reactive prop (`isDark`) invalidates v-memo for all items.
        updatedKeys.length = 0
        await wrapper.setProps({ isDark: true })
        await nextTick()
        expect(updatedKeys).toEqual(['list-0-0', 'list-0-1', 'list-0-2', 'list-0-3'])
        expect(wrapper.findAll('li').every(li => li.attributes('data-dark') === 'true')).toBe(true)
      }
      finally {
        wrapper.unmount()
        removeCustomComponents(customId)
      }
    })

    it('keeps settled TableNode rows stable with v-memo while updating tail rows and reactive props', async () => {
      const makeCell = (text: string, header = false) => ({
        type: 'table_cell' as const,
        header,
        raw: text,
        children: [{ type: 'text' as const, content: text, raw: text }],
      })
      const makeRow = (a: string, b: string) => ({
        type: 'table_row' as const,
        raw: `| ${a} | ${b} |`,
        cells: [makeCell(a), makeCell(b)],
      })

      const header = {
        type: 'table_row' as const,
        raw: '| A | B |',
        cells: [makeCell('A', true), makeCell('B', true)],
      }
      const row0 = makeRow('r0a', 'r0b')
      const row1 = makeRow('r1a', 'r1b')

      const wrapper = mount(TableNode, {
        props: {
          node: {
            type: 'table',
            header,
            rows: [row0, row1],
            raw: '',
            loading: true,
          },
          indexKey: 'tbl-0',
          fade: false,
        },
      })

      try {
        const rowsBefore = wrapper.findAll('tbody tr').map(r => r.element)
        const td0Before = wrapper.findAll('tbody tr')[0]!.find('td').element

        await wrapper.setProps({
          node: {
            type: 'table',
            header,
            rows: [row0, makeRow('r1a', 'r1b updated'), makeRow('r2a', 'r2b')],
            raw: '',
            loading: false,
          },
        })
        await nextTick()

        const rowsAfter = wrapper.findAll('tbody tr').map(r => r.element)
        expect(rowsAfter).toHaveLength(3)
        expect(rowsAfter[0]).toBe(rowsBefore[0])
        expect(rowsAfter[1]).toBe(rowsBefore[1])
        expect(wrapper.findAll('tbody tr')[0]!.find('td').element).toBe(td0Before)
        expect(wrapper.findAll('tbody tr')[1]!.text()).toContain('r1b updated')
        expect(wrapper.findAll('tbody tr')[2]!.text()).toContain('r2b')

        // Changing `customId` invalidates v-memo and updates cell attributes.
        await wrapper.setProps({ customId: 'tbl-custom' })
        await nextTick()
        expect(wrapper.findAll('tbody tr')[0]!.get('.text-node').attributes('custom-id')).toBe('tbl-custom')
      }
      finally {
        wrapper.unmount()
      }
    })
  })

  describe('codeBlockNode cold first-block frame split', () => {
    it('yields one animation frame between cold stream-diffs load and createEditor while streaming, but not when final:true', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const rafQueue: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', ((cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      }) as typeof requestAnimationFrame)
      vi.stubGlobal('cancelAnimationFrame', (() => {}) as typeof cancelAnimationFrame)

      const createEditor = vi.fn(async () => {})
      const createCodeBlockRuntime = vi.fn(() => ({
        createEditor,
        cleanupEditor: vi.fn(),
        safeClean: vi.fn(),
        whenVisualReady: async () => true,
      }))
      const getRuntimeSpy = vi.spyOn(streamDiffs, 'getStreamDiffsRuntime').mockImplementation(async () => {
        // Simulate real getStreamDiffsRuntime marking runtime ready on first load.
        return {
          createCodeBlockRuntime,
        }
      })

      resetCodeBlockRuntimeReadyForTest()
      const streamingFinal = ref(false)
      const streamingWrapper = mount(CodeBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'ts',
            code: 'const a = 1',
            raw: '```ts\nconst a = 1\n```',
            loading: false,
          },
          loading: false,
          stream: true,
        },
        global: {
          provide: {
            markstreamTextFinal: streamingFinal,
          },
        },
      })

      try {
        await nextTick()
        await Promise.resolve()
        await Promise.resolve()

        // Cold runtime load happened, PreCodeBlock is visibly mounted, and
        // createEditor has NOT stacked into the same frame yet.
        expect(getRuntimeSpy).toHaveBeenCalledTimes(1)
        expect(streamingWrapper.find('pre.code-pre-fallback').exists()).toBe(true)
        expect(createCodeBlockRuntime).not.toHaveBeenCalled()
        expect(createEditor).not.toHaveBeenCalled()
        expect(rafQueue.length).toBeGreaterThan(0)

        // Advance one animation frame -> helper init + createEditor proceeds.
        while (rafQueue.length > 0)
          rafQueue.shift()?.(16.7)
        await vi.waitFor(() => {
          expect(createCodeBlockRuntime).toHaveBeenCalledTimes(1)
          expect(createEditor).toHaveBeenCalledTimes(1)
        })
      }
      finally {
        streamingWrapper.unmount()
      }

      // Now verify `final: true` does NOT wait for the cold-split rAF.
      createCodeBlockRuntime.mockClear()
      createEditor.mockClear()
      rafQueue.length = 0
      resetCodeBlockRuntimeReadyForTest()

      const staticWrapper = mount(CodeBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'ts',
            code: 'const b = 2',
            raw: '```ts\nconst b = 2\n```',
            loading: false,
          },
          loading: false,
          stream: true,
        },
        global: {
          provide: {
            markstreamTextFinal: ref(true),
          },
        },
      })

      try {
        await vi.waitFor(() => {
          expect(createCodeBlockRuntime).toHaveBeenCalledTimes(1)
          expect(createEditor).toHaveBeenCalledTimes(1)
        })
      }
      finally {
        staticWrapper.unmount()
      }
    })
  })
})
