import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import NodeRenderer from '../src/components/NodeRenderer'
import { flushAll } from './setup/flush-all'

const text = (content: string) => ({ type: 'text', content, raw: content })
const span = (type: string, ...children: any[]) => ({ type, raw: '', children })

async function render(props: Record<string, unknown>) {
  const wrapper = mount(NodeRenderer, { props: { typewriter: false, batchRendering: false, final: true, ...props } })
  await flushAll()
  return wrapper
}

describe('inline spans nested in a span of the same type', () => {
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
    const wrapper = await render({ nodes })

    expect(wrapper.findAll(tag).map(el => el.text())).toEqual(['a b c d e', 'b c d', 'c'])
    wrapper.unmount()
  })

  it.each([
    ['*foo _bar_ baz*', 'em'],
    ['**foo __bar__ baz**', 'strong'],
    ['~~foo ~~bar~~ baz~~', 'del'],
    ['==foo ==bar== baz==', 'mark'],
    ['++foo ++bar++ baz++', 'ins'],
  ])('keeps the inner word of %s', async (content, tag) => {
    const wrapper = await render({ content })

    expect(wrapper.get('p').text()).toBe('foo bar baz')
    expect(wrapper.get(`${tag} ${tag}`).text()).toBe('bar')
    wrapper.unmount()
  })
})
