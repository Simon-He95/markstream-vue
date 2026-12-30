import { afterEach, describe, expect, it } from 'vitest'
import Vue from 'vue'
import NodeRenderer from '../src/components/MarkdownRenderCompat.vue'

const text = (content: string) => ({ type: 'text', content, raw: content })
const span = (type: string, ...children: any[]) => ({ type, raw: '', children })

const apps: Vue[] = []
afterEach(() => {
  apps.splice(0).forEach(app => app.$destroy())
  document.body.innerHTML = ''
})

async function render(props: Record<string, unknown>) {
  const app = new Vue({
    render: h => h(NodeRenderer, {
      props: {
        typewriter: false,
        final: true,
        batchRendering: false,
        deferNodesUntilVisible: false,
        viewportPriority: false,
        ...props,
      },
    }),
  }).$mount()
  apps.push(app)
  document.body.appendChild(app.$el)
  await Vue.nextTick()
  return app.$el
}

const textOf = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim()

describe('vue2 inline spans nested in a span of the same type', () => {
  it.each([
    ['emphasis', 'em'],
    ['strong', 'strong'],
    ['strikethrough', 'del'],
    ['highlight', 'mark'],
    ['insert', 'ins'],
    ['subscript', 'sub'],
    ['superscript', 'sup'],
  ])('renders every level of nested %s nodes', async (type, tag) => {
    const inner = span(type, text('b '), span(type, text('c')), text(' d'))
    const nodes = [span('paragraph', span(type, text('a '), inner, text(' e')))]
    const el = await render({ nodes })

    expect([...el.querySelectorAll(tag)].map(textOf)).toEqual(['a b c d e', 'b c d', 'c'])
  })

  it.each([
    ['*foo _bar_ baz*', 'em'],
    ['**foo __bar__ baz**', 'strong'],
    ['~~foo ~~bar~~ baz~~', 'del'],
    ['==foo ==bar== baz==', 'mark'],
    ['++foo ++bar++ baz++', 'ins'],
  ])('keeps the inner word of %s', async (content, tag) => {
    const el = await render({ content })

    expect(textOf(el.querySelector('p'))).toBe('foo bar baz')
    expect(textOf(el.querySelector(`${tag} ${tag}`))).toBe('bar')
  })
})
