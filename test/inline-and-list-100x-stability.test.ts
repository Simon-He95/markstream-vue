/**
 * @vitest-environment jsdom
 */

import type { TableNode as ParsedTableNode } from 'stream-markdown-parser'
import { mount } from '@vue/test-utils'
import { getMarkdown, parseMarkdownToStructure } from 'stream-markdown-parser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, onUpdated, reactive, ref, shallowRef } from 'vue'
import CodeBlockNode from '../src/components/CodeBlockNode/CodeBlockNode.vue'
import { markCodeBlockRuntimeReady, resetCodeBlockRuntimeReadyForTest } from '../src/components/CodeBlockNode/runtime'
import * as streamDiffs from '../src/components/CodeBlockNode/streamDiffs'
import HeadingNode from '../src/components/HeadingNode/HeadingNode.vue'
import InlineCodeNode from '../src/components/InlineCodeNode/InlineCodeNode.vue'
import LinkNode from '../src/components/LinkNode/LinkNode.vue'
import MathBlockNode from '../src/components/MathBlockNode/MathBlockNode.vue'
import * as katexMod from '../src/components/MathInlineNode/katex'
import NodeChildRenderer from '../src/components/NodeChildRenderer/NodeChildRenderer.vue'
import NodeRenderer from '../src/components/NodeRenderer'
import ParagraphNode from '../src/components/ParagraphNode/ParagraphNode.vue'
import StrongNode from '../src/components/StrongNode/StrongNode.vue'
import TableNode from '../src/components/TableNode/TableNode.vue'
import TextNode from '../src/components/TextNode/TextNode.vue'
import MarkdownRender, { ListNode } from '../src/exports'
import { removeCustomComponents, setCustomComponents } from '../src/utils/nodeComponents'
import { MARKSTREAM_NODE_LIFECYCLE_KEY } from '../src/utils/nodeLifecycle'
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
      const streamState = new Map([['final-inline', 'fo']])
      const wrapper = mount(InlineCodeNode, {
        props: {
          node: { type: 'inline_code', code: 'foo', raw: '`foo`' },
        },
        attrs: { 'index-key': 'final-inline' },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: textFinal,
            markstreamTextStreamState: streamState,
          },
        },
      })

      try {
        const settled = wrapper.get('code.inline-code > span').element
        const text = settled.firstChild
        expect(settled.textContent).toBe('foo')
        textFinal.value = false
        await flushAll()
        expect(wrapper.find('.inline-code-stream-delta').exists()).toBe(false)
        await wrapper.setProps({
          node: { type: 'inline_code', code: 'foobar', raw: '`foobar`' },
        })
        await flushAll()

        expect(wrapper.get('code.inline-code > span').element).toBe(settled)
        expect(settled.firstChild).toBe(text)
        expect(wrapper.get('.inline-code-stream-delta').text()).toBe('bar')
        expect(wrapper.text()).toBe('foobar')
      }
      finally {
        wrapper.unmount()
      }
    })
  })

  it('seeds a finalized text remount with visible content before streaming again', async () => {
    const final = ref(true)
    const streamState = new Map([['final-text', 'Initial']])
    const wrapper = mount(TextNode, {
      props: { node: { type: 'text', content: 'Initial settled', raw: 'Initial settled' } },
      attrs: { 'index-key': 'final-text' },
      global: { provide: { markstreamTextFinal: final, markstreamTextStreamState: streamState } },
    })

    try {
      await flushAll()
      const text = wrapper.get('.text-node > span:first-child').element.firstChild
      final.value = false
      await wrapper.setProps({ node: { type: 'text', content: 'Initial settled delta', raw: 'Initial settled delta' } })
      await flushAll()
      expect(wrapper.get('.text-node > span:first-child').element.firstChild).toBe(text)
      expect(wrapper.findAll('.text-node-stream-delta').map(node => node.text())).toEqual(['delta'])
    }
    finally {
      wrapper.unmount()
    }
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
    it('updates only the task item that changed while a task list streams', async () => {
      const updatedItems: string[] = []
      const wrapper = mount(MarkdownRender, {
        props: { content: '- [x] first\n- [ ] second\n- [ ] third', final: false, smoothStreaming: false },
        global: {
          mixins: [{
            updated(this: any) {
              if (this.$el?.matches?.('li.list-item'))
                updatedItems.push(this.$el.textContent.trim())
            },
          }],
        },
      })

      try {
        await flushAll()
        updatedItems.length = 0
        await wrapper.setProps({ content: '- [x] first\n- [ ] second\n- [ ] third grows' })
        await flushAll()

        expect(updatedItems).toEqual(['third grows'])
        expect(wrapper.findAll('li').map(item => item.text())).toEqual(['first', 'second', 'third grows'])

        // Checking a box in the middle has to reach the screen.
        await wrapper.setProps({ content: '- [x] first\n- [x] second\n- [ ] third grows' })
        await flushAll()
        expect(wrapper.findAll('.checkbox-node').map(box => box.attributes('aria-label')))
          .toEqual(['checked', 'checked', 'unchecked'])
      }
      finally {
        wrapper.unmount()
      }
    })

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

    it('keeps settled TableNode rows stable while updating tail rows and reactive props', async () => {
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

        // Changing `customId` updates the cell attributes.
        await wrapper.setProps({ customId: 'tbl-custom' })
        await nextTick()
        expect(wrapper.findAll('tbody tr')[0]!.get('.text-node').attributes('custom-id')).toBe('tbl-custom')
      }
      finally {
        wrapper.unmount()
      }
    })
  })

  it.each(['table', 'cells', 'cell'])('renders in-place table edits with a reactive %s', async (reactivePart) => {
    const source = '| Header | Heading |\n| --- | --- |\n| initial | cell |'
    const parsed = parseMarkdownToStructure(source, getMarkdown('reactive-table'), { final: true })[0] as ParsedTableNode
    const node = reactivePart === 'table' ? reactive(parsed) : parsed
    const row = node.rows[0]!
    if (reactivePart === 'cells') {
      node.header.cells = reactive(node.header.cells)
      row.cells = reactive(row.cells)
    }
    else if (reactivePart === 'cell') {
      node.header.cells[0] = reactive(node.header.cells[0]!)
      row.cells[0] = reactive(row.cells[0]!)
    }
    const replacement = parseMarkdownToStructure(source.replace('initial', 'changed'), getMarkdown('reactive-table-replacement'), { final: true })[0] as ParsedTableNode
    const nodes = [node]
    const wrapper = mount(defineComponent({
      setup: () => () => [
        h(MarkdownRender, { nodes, final: true, fade: false }),
        h(TableNode, { node: node as InstanceType<typeof TableNode>['$props']['node'], indexKey: 'reactive', fade: false }),
      ],
    }))

    try {
      await flushAll()
      node.header.cells[0]!.align = 'center'
      row.cells[0]!.align = 'right'
      await nextTick()
      expect(wrapper.findAll('th:first-child').map(cell => cell.classes())).toEqual([['text-center'], ['text-center']])
      expect(wrapper.findAll('td:first-child').map(cell => cell.classes())).toEqual([['text-right'], ['text-right']])

      const replacementCell = replacement.rows[0]!.cells[0]!
      if (reactivePart === 'cell')
        row.cells[0]!.children = replacementCell.children
      else
        row.cells[0] = replacementCell
      await nextTick()
      expect(wrapper.findAll('td:first-child').map(cell => cell.text())).toEqual(['changed', 'changed'])
    }
    finally {
      wrapper.unmount()
    }
  })

  it('mounts a standalone TableNode without a missing-injection warning', () => {
    const source = '| Header |\n| --- |\n| Body |'
    const node = parseMarkdownToStructure(source, getMarkdown('standalone-table'), { final: true })[0]
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const wrapper = mount(TableNode, {
      props: { node: node as InstanceType<typeof TableNode>['$props']['node'], indexKey: 'standalone' },
    })

    try {
      expect(wrapper.get('td').text()).toBe('Body')
      expect(warn.mock.calls.flat().join('\n')).not.toContain('markstreamCanCacheTable')
    }
    finally {
      wrapper.unmount()
      warn.mockRestore()
    }
  })

  it('updates reactive header and body text leaves in a final MarkdownRender table', async () => {
    const source = '| Header | Heading |\n| --- | --- |\n| initial | cell |'
    const node = parseMarkdownToStructure(source, getMarkdown('reactive-table-text'), { final: true })[0] as ParsedTableNode
    const header = node.header.cells[0]!.children
    const body = node.rows[0]!.cells[0]!.children
    const headerText = reactive(header[0] as { type: 'text', content: string, raw: string })
    const bodyText = reactive(body[0] as { type: 'text', content: string, raw: string })
    header[0] = headerText
    body[0] = bodyText
    const nodes = [node]
    const wrapper = mount(defineComponent({
      setup: () => () => h(MarkdownRender, { nodes, final: true, fade: true }),
    }))

    try {
      await flushAll()
      expect(wrapper.get('th:first-child').text()).toBe('Header')
      expect(wrapper.get('td:first-child').text()).toBe('initial')
      headerText.content = 'Updated header'
      bodyText.content = 'Updated body'
      await nextTick()
      expect(wrapper.get('th:first-child').text()).toBe('Updated header')
      expect(wrapper.get('td:first-child').text()).toBe('Updated body')
    }
    finally {
      wrapper.unmount()
    }
  })

  it('renders plain cells from Markdown content without mounting text components', async () => {
    const wrapper = mount(MarkdownRender, {
      props: { content: '| Header |\n| --- |\n| Body |', final: true, fade: false },
    })

    try {
      await flushAll()
      expect(wrapper.get('th .text-node').text()).toBe('Header')
      expect(wrapper.get('td .text-node').text()).toBe('Body')
      expect(wrapper.findComponent(TextNode).exists()).toBe(false)
    }
    finally {
      wrapper.unmount()
    }
  })

  it.each([true, false])('resumes table cell fades when a final table starts streaming (same commit: %s)', async (sameCommit) => {
    const source = '| Header | Title |\n| --- | --- |\n| initial | cell |'
    const wrapper = mount(MarkdownRender, {
      props: {
        content: source,
        final: true,
        fade: true,
        typewriter: true,
        smoothStreaming: false,
        parseCoalesceMs: 0,
        viewportPriority: false,
        deferNodesUntilVisible: false,
        batchRendering: false,
      },
    })

    try {
      await flushAll()
      const table = wrapper.get('table').element
      const settled = wrapper.get('tbody td:first-child .text-node').element
      const settledText = settled.querySelector('span')?.firstChild
      if (!sameCommit) {
        await wrapper.setProps({ final: false })
        await flushAll()
      }
      await wrapper.setProps({ content: source.replace('cell |', 'cell expanded |'), final: false })
      await flushAll()
      expect(wrapper.get('table').element).toBe(table)
      expect(wrapper.get('tbody td:first-child .text-node').element).toBe(settled)
      expect(settledText).toBeInstanceOf(Text)
      expect(settled.querySelector('span')?.firstChild).toBe(settledText)
      const cell = wrapper.findAll('td')[1]!
      expect(cell.text()).toBe('cell expanded')
      expect(cell.get('.text-node-stream-delta').text()).toBe('expanded')
    }
    finally {
      wrapper.unmount()
    }
  })

  it.each([true, false])('renders replacement cells published in a new table (row raw changes: %s)', async (updateRaw) => {
    const source = '| Header | Heading |\n| --- | --- |\n| initial | cell |'
    const table = parseMarkdownToStructure(source, getMarkdown('table-republished'), { final: true })[0] as ParsedTableNode
    const nodes = shallowRef([table])
    const wrapper = mount(defineComponent({
      setup: () => () => h(MarkdownRender, { nodes: nodes.value, final: true, fade: true }),
    }))

    try {
      await flushAll()
      expect(wrapper.get('th:first-child').text()).toBe('Header')
      expect(wrapper.get('td:first-child').text()).toBe('initial')
      for (const [row, content] of [[table.header, 'Updated header'], [table.rows[0]!, 'Updated body']] as const) {
        row.cells[0] = { ...row.cells[0]!, align: 'right', children: [{ type: 'text', content, raw: content }] }
        if (updateRaw)
          row.raw = content
      }
      nodes.value = [{ ...table }]
      await flushAll()
      expect(wrapper.get('th:first-child').text()).toBe('Updated header')
      expect(wrapper.get('td:first-child').text()).toBe('Updated body')
      expect(wrapper.get('th:first-child').classes()).toContain('text-right')
      expect(wrapper.get('td:first-child').classes()).toContain('text-right')
    }
    finally {
      wrapper.unmount()
    }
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

    it('skips lifecycle ResizeObserver and offsetHeight when markstreamNodeLifecycleActive is false, and uses borderBoxSize when active', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const rafQueue: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', ((cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      }) as typeof requestAnimationFrame)
      vi.stubGlobal('cancelAnimationFrame', (() => {}) as typeof cancelAnimationFrame)

      let observeCalls = 0
      let unobserveCalls = 0
      let roCallback: ResizeObserverCallback | null = null
      class TrackingResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          roCallback = cb
        }

        observe() {
          observeCalls++
        }

        unobserve() {
          unobserveCalls++
        }

        disconnect() {}
      }
      vi.stubGlobal('ResizeObserver', TrackingResizeObserver as unknown as typeof ResizeObserver)

      const createEditor = vi.fn(async () => {})
      const createCodeBlockRuntime = vi.fn(() => ({
        createEditor,
        cleanupEditor: vi.fn(),
        safeClean: vi.fn(),
        whenVisualReady: async () => true,
      }))
      vi.spyOn(streamDiffs, 'getStreamDiffsRuntime').mockResolvedValue({ createCodeBlockRuntime })
      resetCodeBlockRuntimeReadyForTest()

      const lifecycle = {
        markPending: vi.fn(),
        markSettled: vi.fn(),
        reportHeight: vi.fn(),
      }

      // 1. Inactive lifecycle: 0 ResizeObserver calls, 0 markPending/reportHeight calls.
      const inactiveWrapper = mount(CodeBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'ts',
            code: 'const x = 1',
            raw: '```ts\nconst x = 1\n```',
            loading: false,
          },
          loading: false,
          stream: true,
        },
        attrs: { 'index-key': 'cb-inactive' },
        global: {
          provide: {
            [MARKSTREAM_NODE_LIFECYCLE_KEY as symbol]: lifecycle,
            markstreamNodeLifecycleActive: ref(false),
            markstreamTextFinal: ref(true),
          },
        },
      })

      try {
        await vi.waitFor(() => expect(createEditor).toHaveBeenCalledTimes(1))
        while (rafQueue.length > 0)
          rafQueue.shift()?.(16.7)
        await flushAll()

        expect(observeCalls).toBe(0)
        expect(lifecycle.markPending).not.toHaveBeenCalled()
        expect(lifecycle.reportHeight).not.toHaveBeenCalled()
      }
      finally {
        inactiveWrapper.unmount()
      }

      // 2. Active lifecycle: observes via ResizeObserver, reports borderBoxSize without offsetHeight, unobserves on unmount.
      createEditor.mockClear()
      const activeWrapper = mount(CodeBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'ts',
            code: 'const y = 2',
            raw: '```ts\nconst y = 2\n```',
            loading: false,
          },
          loading: false,
          stream: true,
        },
        attrs: { 'index-key': 'cb-active' },
        global: {
          provide: {
            [MARKSTREAM_NODE_LIFECYCLE_KEY as symbol]: lifecycle,
            markstreamNodeLifecycleActive: ref(true),
            markstreamTextFinal: ref(true),
          },
        },
      })

      try {
        await nextTick()
        expect(observeCalls).toBe(1)
        const containerEl = activeWrapper.get('[data-markstream-code-block="1"]').element as HTMLElement
        const offsetHeightSpy = vi.spyOn(containerEl, 'offsetHeight', 'get').mockReturnValue(999)

        roCallback?.(
          [{
            target: containerEl,
            borderBoxSize: [{ blockSize: 248.4, inlineSize: 600 }],
            contentRect: { height: 248.4 },
          } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )

        await vi.waitFor(() => {
          expect(lifecycle.markPending).toHaveBeenCalledWith('cb-active')
          expect(lifecycle.reportHeight).toHaveBeenCalledWith('cb-active', 248)
          expect(lifecycle.markSettled).toHaveBeenCalledWith('cb-active')
        })
        expect(offsetHeightSpy).not.toHaveBeenCalled()
      }
      finally {
        activeWrapper.unmount()
      }
      expect(unobserveCalls).toBe(1)
    })

    it('cancels deferred warm streaming creation on unmount and flushes immediately when final flips true (Guardrail #3)', async () => {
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
      vi.spyOn(streamDiffs, 'getStreamDiffsRuntime').mockResolvedValue({ createCodeBlockRuntime })
      markCodeBlockRuntimeReady()

      // 1. Transient block unmounts before the 1-rAF deferral fires -> createEditor never runs.
      const transientWrapper = mount(CodeBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'ts',
            code: 'const transient = 1',
            raw: '```ts\nconst transient = 1\n```',
            loading: false,
          },
          loading: false,
          stream: true,
        },
        global: {
          provide: {
            markstreamTextFinal: ref(false),
          },
        },
      })

      await nextTick()
      await Promise.resolve()
      await Promise.resolve()
      expect(createEditor).not.toHaveBeenCalled()
      transientWrapper.unmount()
      while (rafQueue.length > 0)
        rafQueue.shift()?.(16.7)
      await Promise.resolve()
      expect(createEditor).not.toHaveBeenCalled()

      // 2. Mounted block flushes immediately when inheritedTextFinal flips true (without needing rAF).
      const finalFlag = ref(false)
      const settlingWrapper = mount(CodeBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'ts',
            code: 'const settled = 2',
            raw: '```ts\nconst settled = 2\n```',
            loading: false,
          },
          loading: false,
          stream: true,
        },
        global: {
          provide: {
            markstreamTextFinal: finalFlag,
          },
        },
      })

      try {
        await nextTick()
        await Promise.resolve()
        await Promise.resolve()
        expect(createEditor).not.toHaveBeenCalled()

        finalFlag.value = true
        await vi.waitFor(() => {
          expect(createEditor).toHaveBeenCalledTimes(1)
        })
      }
      finally {
        settlingWrapper.unmount()
      }
    })
  })

  describe('mathBlockNode zero-reflow fast path (Guardrail #4)', () => {
    it('skips ResizeObserver and offsetHeight when getKatexSync already rendered final HTML', async () => {
      let observeCalls = 0
      class CountingRO {
        observe() {
          observeCalls++
        }

        disconnect() {}
      }
      vi.stubGlobal('ResizeObserver', CountingRO as unknown as typeof ResizeObserver)
      vi.spyOn(katexMod, 'getKatexSync').mockReturnValue({
        renderToString: (src: string) => `<span class="katex">${src}</span>`,
      } as any)

      const wrapper = mount(MathBlockNode, {
        props: {
          node: {
            type: 'math_block',
            content: 'E = mc^2',
            raw: '$$E = mc^2$$',
            loading: false,
          },
          indexKey: 'math-sync-0',
        },
        global: {
          provide: {
            markstreamNodeLifecycleActive: ref(false),
          },
        },
      })

      try {
        await flushAll()
        expect(wrapper.find('.katex').exists()).toBe(true)
        expect(observeCalls).toBe(0)
      }
      finally {
        wrapper.unmount()
      }
    })

    it('disables math-fade CSS leave transition when markstreamTextFinal is true', async () => {
      const textFinal = ref(false)
      const wrapper = mount(MathBlockNode, {
        props: {
          node: {
            type: 'math_block',
            content: 'x + y',
            raw: '$$x + y$$',
            loading: true,
          },
          indexKey: 'math-final-0',
        },
        global: {
          provide: {
            markstreamTextFinal: textFinal,
          },
        },
      })

      try {
        expect(wrapper.get('transition-stub').attributes('name')).toBe('math-fade')
        expect(wrapper.get('transition-stub').attributes('css')).toBe('true')

        textFinal.value = true
        await nextTick()
        expect(wrapper.get('transition-stub').attributes('css')).toBe('false')
      }
      finally {
        wrapper.unmount()
      }
    })
  })

  describe('slim LinkNode and inline renderer parity (Round 5)', () => {
    it('renders StrongNode, HeadingNode, and slim LinkNode attrs cleanly', async () => {
      const strongWrapper = mount(StrongNode, {
        props: {
          node: {
            type: 'strong',
            raw: '**bold `code`**',
            children: [
              { type: 'text', content: 'bold ', raw: 'bold ' },
              { type: 'inline_code', code: 'code', raw: '`code`' },
            ],
          },
          indexKey: 's-0',
        },
      })

      const headingWrapper = mount(HeadingNode, {
        props: {
          node: {
            type: 'heading',
            level: 2,
            text: 'Title',
            raw: '## Title',
            children: [
              { type: 'text', content: 'Title', raw: 'Title' },
            ],
          },
          indexKey: 'h-0',
        },
      })

      const linkWrapper = mount(LinkNode, {
        props: {
          node: {
            type: 'link',
            href: 'https://example.com',
            title: 'Example',
            text: 'Example',
            raw: '[Example](https://example.com "Example")',
            loading: false,
            attrs: [['rel', 'opener external']],
            children: [
              { type: 'text', content: 'Example', raw: 'Example' },
            ],
          } as any,
          indexKey: 'l-0',
        },
        attrs: {
          'data-probe': 'ok',
        },
      })

      try {
        expect(strongWrapper.text()).toBe('bold code')
        expect(strongWrapper.get('.text-node').attributes('index-key')).toBe('s-0-0')

        expect(headingWrapper.get('h2').text()).toBe('Title')
        expect(headingWrapper.get('.text-node').attributes('index-key')).toBe('h-0-0')

        const a = linkWrapper.get('a.link-node')
        expect(a.attributes('href')).toBe('https://example.com')
        expect(a.attributes('target')).toBe('_blank')
        expect(a.attributes('rel')).toBe('external noopener noreferrer')
        expect(a.attributes('data-probe')).toBe('ok')
        expect(a.get('.text-node').attributes('index-key')).toBe('l-0-0')
      }
      finally {
        strongWrapper.unmount()
        headingWrapper.unmount()
        linkWrapper.unmount()
      }
    })
  })

  describe('lazy TextNode, InlineCodeNode, and NodeChildRenderer Round 3 invariants', () => {
    it('adopts initial settled Text node without rewrite on first lazy mutation and preserves stream state on remount', async () => {
      const streamState = new Map<string, string>()
      const wrapper = mount(TextNode, {
        props: {
          node: { type: 'text', content: 'Initial settled', raw: 'Initial settled' },
        },
        attrs: {
          'index-key': 'lazy-text-0',
        },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: ref(false),
            markstreamTextStreamState: streamState,
          },
        },
        attachTo: document.body,
      })

      try {
        // Initial mount preserves streaming markup and records stream state without creating deltas.
        expect(streamState.get('lazy-text-0')).toBe('Initial settled')
        expect(wrapper.find('.text-node-stream-delta').exists()).toBe(false)
        const settledSpan = wrapper.get('.text-node > span:first-child')
        const initialTextNode = settledSpan.element.firstChild as Text
        expect(initialTextNode.nodeType).toBe(Node.TEXT_NODE)
        expect(initialTextNode.data).toBe('Initial settled')

        // Select text inside the settled node BEFORE the first lazy mutation.
        const sel = document.getSelection()!
        const range = document.createRange()
        range.setStart(initialTextNode, 0)
        range.setEnd(initialTextNode, 7)
        sel.removeAllRanges()
        sel.addRange(range)
        expect(sel.toString()).toBe('Initial')

        // First mutation lazily instantiates controller seeded with 'Initial settled',
        // adopts initialTextNode without rewrite, and fades only the appended word.
        await wrapper.setProps({
          node: { type: 'text', content: 'Initial settled delta', raw: 'Initial settled delta' },
        })
        await flushAll()

        expect(wrapper.get('.text-node > span:first-child').element.firstChild).toBe(initialTextNode)
        expect(sel.toString()).toBe('Initial')
        expect(wrapper.get('.text-node-stream-delta').text()).toBe('delta')
        expect(streamState.get('lazy-text-0')).toBe('Initial settled delta')
      }
      finally {
        wrapper.unmount()
      }

      // Virtual-window remount with identical persisted content must NOT re-fade.
      const remountSame = mount(TextNode, {
        props: {
          node: { type: 'text', content: 'Initial settled delta', raw: 'Initial settled delta' },
        },
        attrs: { 'index-key': 'lazy-text-0' },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: ref(false),
            markstreamTextStreamState: streamState,
          },
        },
      })
      try {
        expect(remountSame.find('.text-node-stream-delta').exists()).toBe(false)
        expect(remountSame.text()).toBe('Initial settled delta')
      }
      finally {
        remountSame.unmount()
      }

      // Virtual-window remount with newly appended suffix only fades the new suffix.
      const remountExtended = mount(TextNode, {
        props: {
          node: { type: 'text', content: 'Initial settled delta more', raw: 'Initial settled delta more' },
        },
        attrs: { 'index-key': 'lazy-text-0' },
        global: {
          provide: {
            markstreamFade: ref(true),
            markstreamTextFinal: ref(false),
            markstreamTextStreamState: streamState,
          },
        },
      })
      try {
        expect(remountExtended.get('.text-node-stream-delta').text()).toBe('more')
        expect(remountExtended.text()).toBe('Initial settled delta more')
      }
      finally {
        remountExtended.unmount()
      }
    })

    it('handles in-place text -> custom-tag transitions on the same NodeChildRenderer instance', async () => {
      const customId = 'node-child-renderer-dynamic-tag'
      const MyWidget = defineComponent({
        props: ['node'],
        setup(_props, { slots }) {
          return () => h('aside', { class: 'my-widget' }, slots.default?.())
        },
      })
      setCustomComponents(customId, { 'my-widget': MyWidget as any })
      const components = {
        'text': TextNode,
        'my-widget': MyWidget,
      }

      const wrapper = mount(NodeChildRenderer, {
        props: {
          node: { type: 'text', content: '<my-widget', raw: '<my-widget' },
          components,
          customId,
          indexKey: 'inline-0',
        },
      })

      try {
        expect(wrapper.find('.text-node').exists()).toBe(true)
        expect(wrapper.find('.my-widget').exists()).toBe(false)

        await wrapper.setProps({
          node: {
            type: 'my-widget',
            raw: '<my-widget>hello</my-widget>',
            content: 'hello',
            loading: false,
            children: [{ type: 'text', content: 'hello', raw: 'hello' }],
          },
        })
        await flushAll()

        expect(wrapper.find('.my-widget').exists()).toBe(true)
        expect(wrapper.get('.my-widget').text()).toBe('hello')
      }
      finally {
        wrapper.unmount()
        removeCustomComponents(customId)
      }
    })
  })
})
