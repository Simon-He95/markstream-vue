/**
 * @vitest-environment jsdom
 */
import type { VueWrapper } from '@vue/test-utils'
import { flushPromises, mount } from '@vue/test-utils'
import { getMarkdown, parseMarkdownToStructure } from 'stream-markdown-parser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import HtmlBlockNode from '../src/components/HtmlBlockNode/HtmlBlockNode.vue'

// Warm the async StructuredNodeRenderer chunk (NodeRenderer → BlockquoteNode)
// before tests run. HtmlBlockNode only loads it lazily when a structured child
// renders, and on slow CI workers that dynamic import can resolve after the
// jsdom teardown, surfacing as an EnvironmentTeardownError that fails the
// whole worker.
await import('../src/components/NodeRenderer')

describe('htmlBlockNode streaming DOM stability', () => {
  // Unmount wrappers before the environment tears down. Leaving a mounted
  // renderer alive lets its pending async-component loads resolve after the
  // jsdom teardown, which surfaces as an EnvironmentTeardownError unhandled
  // rejection and fails the whole worker.
  const wrappers: VueWrapper<any>[] = []
  afterEach(async () => {
    while (wrappers.length) {
      const wrapper = wrappers.pop()
      if (wrapper) {
        try {
          await flushPromises()
          await nextTick()
          wrapper.unmount()
        }
        catch {}
      }
    }
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.unstubAllGlobals()
  })

  function trackMount(component: any, options: Record<string, unknown>) {
    const wrapper = mount(component, options as any)
    wrappers.push(wrapper as VueWrapper<any>)
    return wrapper
  }
  for (const indent of ['', ' ', '  ', '   ']) {
    it.each([['LF', ['\n']], ['whole CRLF', ['\r\n']], ['split CRLF', ['\r', '\n']]] as const)(`keeps a table across %s and a growing tail (indent=${indent.length})`, async (_, newline) => {
      const md = getMarkdown('html-block-crlf-dom')
      const eol = newline.join('')
      let source = `${indent}<div>${eol}<table><tr><td>1</td></tr></table>${eol}`
      const parse = () => parseMarkdownToStructure(source, md, { final: false, streamParse: true, reuseStableTopLevelNodes: true })[0]
      let node = parse()
      const wrapper = trackMount(HtmlBlockNode, { props: { node } })
      await nextTick()
      const table = wrapper.get('table').element
      for (const chunk of ['</div>', ...newline, 'more', '!']) {
        const previousRaw = String(node.raw)
        source += chunk
        node = parse()
        await wrapper.setProps({ node })
        expect(wrapper.get('table').element).toBe(table)
        expect(String(node.raw).startsWith(previousRaw)).toBe(true)
        expect(node.raw).toBe(source.slice(indent.length))
      }
      expect(wrapper.text()).toContain('more!')
    })
  }

  it('keeps table element stable while loading content grows', async () => {
    const nodeA = {
      type: 'html_block',
      tag: 'table',
      raw: '<table><tr><td>1</td></tr>',
      content: '<table><tr><td>1</td></tr></table>',
      loading: true,
    } as const

    const wrapper = trackMount(HtmlBlockNode, {
      props: {
        node: nodeA as any,
      },
    })

    await nextTick()
    const first = wrapper.find('table').element

    const nodeB = {
      ...nodeA,
      raw: '<table><tr><td>1</td></tr><tr><td>2</td></tr>',
      content: '<table><tr><td>1</td></tr><tr><td>2</td></tr></table>',
      loading: true,
    } as const

    await wrapper.setProps({ node: nodeB as any })
    await nextTick()

    const second = wrapper.find('table').element
    expect(second).toBe(first)
  })

  it('keeps the streamed HTML subtree mounted when loading settles', async () => {
    const loadingNode = {
      type: 'html_block',
      tag: 'div',
      raw: '<div><table><tr><td>1</td></tr>',
      content: '<div><table><tr><td>1</td></tr>',
      loading: true,
    } as const
    const wrapper = trackMount(HtmlBlockNode, { props: { node: loadingNode as any } })
    await nextTick()
    const first = wrapper.find('table').element

    await wrapper.setProps({
      node: {
        ...loadingNode,
        raw: '<div><table><tr><td>1</td></tr></table></div>',
        content: '<div><table><tr><td>1</td></tr></table></div>',
        loading: false,
      } as any,
    })
    await nextTick()

    expect(wrapper.find('table').element).toBe(first)
  })

  it('renders the final content instead of stale structured children', async () => {
    const loadingNode = {
      type: 'html_block',
      tag: 'div',
      raw: '<div><ul><li>',
      content: '<div><ul><li></li></ul></div>',
      loading: true,
      children: [{
        type: 'code_block',
        language: 'plaintext',
        code: 'stale intermediate parse',
        raw: '    stale intermediate parse',
      }],
    }
    const wrapper = trackMount(HtmlBlockNode, { props: { node: loadingNode as any } })
    await nextTick()

    await wrapper.setProps({
      node: {
        type: 'html_block',
        tag: 'div',
        raw: '<div><ul><li>fresh final content</li></ul></div>',
        content: '<div><ul><li>fresh final content</li></ul></div>',
        loading: false,
      } as any,
    })
    await flushPromises()
    await nextTick()

    expect(wrapper.text()).toContain('fresh final content')
    expect(wrapper.text()).not.toContain('stale intermediate parse')
  })

  it('keeps the measured streaming height until the settled DOM commits', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = []
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback)
      }

      observe() {}
      disconnect() {}
    })
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    }))

    const loadingNode = {
      type: 'html_block',
      tag: 'div',
      raw: '<div><p>streaming card</p>',
      content: '<div><p>streaming card</p></div>',
      loading: true,
    }
    const wrapper = trackMount(HtmlBlockNode, { props: { node: loadingNode as any } })
    await nextTick()

    resizeCallbacks[0]!([{
      borderBoxSize: [{ blockSize: 240 }],
      contentRect: { height: 240 },
    } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    await nextTick()

    expect((wrapper.element as HTMLElement).style.minHeight).toBe('240px')

    await wrapper.setProps({
      node: {
        ...loadingNode,
        raw: '<div><p>streaming card</p></div>',
        loading: false,
      } as any,
    })
    await nextTick()

    expect((wrapper.element as HTMLElement).style.minHeight).toBe('240px')
    expect(frames).toHaveLength(1)
    frames.shift()!(0)
    await nextTick()
    expect((wrapper.element as HTMLElement).style.minHeight).toBe('')
  })
})
