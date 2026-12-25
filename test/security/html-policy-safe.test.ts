/**
 * @vitest-environment jsdom
 */

import { mount } from '@vue/test-utils'
import { getMarkdown, parseMarkdownToStructure, SAFE_ALLOWED_HTML_TAGS, sanitizeHtmlAttrs, sanitizeHtmlContent } from 'stream-markdown-parser'
import { describe, expect, it } from 'vitest'
import { createSSRApp, defineComponent, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import MarkdownRender from '../../src/components/NodeRenderer'
import { parseHtmlToVNodes } from '../../src/utils/htmlRenderer'
import payloads from '../fixtures/security/html-xss-corpus.json'
import { flushAll } from '../setup/flush-all'

const SafeCard = defineComponent({
  name: 'SafeCard',
  setup(_, { attrs, slots }) {
    return () => h('section', attrs, slots.default?.())
  },
})

function expectNoExecutableMarkup(html: string) {
  const root = document.createElement('div')
  root.innerHTML = html

  expect(root.querySelector('script')).toBeNull()

  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      expect(attr.name).not.toMatch(/^on/i)

      if (['href', 'src', 'xlink:href', 'action', 'data', 'srcdoc', 'formaction', 'poster'].includes(attr.name.toLowerCase())) {
        expect(attr.value).not.toMatch(/javascript:/i)
        expect(attr.value).not.toMatch(/vbscript:/i)
        expect(attr.value).not.toMatch(/data:text\/html/i)
      }

      if (attr.name.toLowerCase() === 'style') {
        expect(attr.value).not.toMatch(/javascript:/i)
        expect(attr.value).not.toMatch(/expression\s*\(/i)
        expect(attr.value).not.toMatch(/@import/i)
      }
    }
  }
}

function collectProps(nodes: any[], out: Record<string, unknown>[] = []) {
  for (const node of nodes) {
    if (!node || typeof node !== 'object')
      continue

    out.push(node.props ?? {})

    const children = node.children
    if (Array.isArray(children))
      collectProps(children, out)
  }

  return out
}

function expectNoExecutableProps(props: Record<string, unknown>) {
  for (const [name, value] of Object.entries(props)) {
    const attrName = name.toLowerCase()
    expect(attrName).not.toMatch(/^[.^]/)
    expect(attrName).not.toMatch(/^on/i)
    expect(attrName).not.toContain('/')
    expect(attrName).not.toMatch(/^(?:prop|attr|bool|on|oncapture):/)
    expect(attrName).not.toBe('srcdoc')

    if (typeof value !== 'string')
      continue

    if (['href', 'src', 'xlink:href', 'action', 'data', 'srcdoc', 'formaction', 'poster'].includes(attrName)) {
      expect(value).not.toMatch(/javascript:/i)
      expect(value).not.toMatch(/vbscript:/i)
      expect(value).not.toMatch(/data:text\/html/i)
    }

    if (attrName === 'style') {
      expect(value).not.toMatch(/javascript:/i)
      expect(value).not.toMatch(/expression\s*\(/i)
      expect(value).not.toMatch(/@import/i)
    }
  }
}

describe('htmlPolicy safe security corpus', () => {
  it('does not include safe-blocked tags in the safe allowlist', () => {
    const blocked = [
      'script',
      'base',
      'button',
      'datalist',
      'dialog',
      'embed',
      'fieldset',
      'form',
      'iframe',
      'input',
      'legend',
      'link',
      'meta',
      'object',
      'optgroup',
      'option',
      'output',
      'param',
      'select',
      'style',
      'template',
      'textarea',
      'title',
    ]
    const overlap = blocked.filter(tag => SAFE_ALLOWED_HTML_TAGS.has(tag))

    expect(overlap).toEqual([])
  })

  it.each(payloads)('does not create executable DOM for $name', ({ html }) => {
    expectNoExecutableMarkup(sanitizeHtmlContent(html, 'safe'))
  })

  it.each(payloads)('does not create executable VNode props for $name', ({ html }) => {
    const nodes = parseHtmlToVNodes(html, { 'safe-card': SafeCard }, 'safe') ?? []
    const props = collectProps(nodes)

    for (const prop of props)
      expectNoExecutableProps(prop)
  })

  it('scrubs unsafe URLs from allowed HTML elements', () => {
    const html = sanitizeHtmlContent('<a href="javascript:alert(1)">x</a><img src="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="><span style="background:url(javascript:alert(1))">x</span>', 'safe')

    expect(html).toContain('<a>x</a>')
    expect(html).toContain('<img>')
    expect(html).not.toContain('src=')
    expect(html).toContain('<span>x</span>')
    expectNoExecutableMarkup(html)
  })

  it.each([
    ['<iframe></script><p>leaked</p></iframe><p>ok</p>'],
    ['<script><iframe></iframe>alert(1)</script><p>ok</p>'],
    ['<style></iframe>.x{background:red}</style><p>ok</p>'],
  ])('does not leave hard-blocked subtree on mismatched closing tags %#', (input) => {
    const html = sanitizeHtmlContent(input, 'safe')

    expect(html).not.toContain('leaked')
    expect(html).not.toContain('alert(1)')
    expect(html).not.toContain('background:red')
    expect(html).toContain('<p>ok</p>')
    expectNoExecutableMarkup(html)
  })

  it('does not leave browser-parsed javascript link protocols after URL entity decoding', () => {
    const payloads = [
      'java&#x09;script:alert(1)',
      'java&#x0D;script:alert(1)',
      'java&#x0A;script:alert(1)',
      'jav&#97;script:alert(1)',
      'javascript&#x3A;alert(1)',
      'javascrip&#x74;:alert(1)',
      '\u000Bjavascript:alert(1)',
      '\fjavascript:alert(1)',
    ]

    for (const payload of payloads) {
      const root = document.createElement('div')
      root.innerHTML = sanitizeHtmlContent(`<a href="${payload}">x</a>`, 'safe')
      const anchor = root.querySelector('a') as HTMLAnchorElement | null

      expect(anchor?.protocol).not.toBe('javascript:')
      expect(anchor?.getAttribute('href') ?? '').not.toMatch(/^javascript:/i)
    }
  })

  it('does not re-enable entity-obfuscated javascript URLs in sanitized HTML output', () => {
    const html = sanitizeHtmlContent('<a href="jav&#x61;script:alert(1)">x</a>', 'safe')

    expect(html).not.toMatch(/javascript:/i)
    expect(html).not.toMatch(/href=["']?javascript/i)
  })

  it('does not re-enable entity-obfuscated javascript URLs in VNode output', () => {
    const nodes = parseHtmlToVNodes('<a href="jav&#x61;script:alert(1)">x</a>', {}, 'safe') ?? []
    const props = (nodes[0] as any)?.props ?? {}

    expect(props.href).toBeUndefined()
  })

  it('sanitizes executable HTML through MarkdownRender safe mode', async () => {
    const wrapper = mount(MarkdownRender, {
      props: {
        content: '<a href="javascript:alert(1)">bad</a><span onclick="alert(1)">x</span>',
        final: true,
        htmlPolicy: 'safe',
        batchRendering: false,
      },
    })

    await flushAll()

    expect(wrapper.html()).not.toMatch(/javascript:/i)
    expect(wrapper.html()).not.toMatch(/\sonclick=/i)
  })

  it.each([
    '<a href="java',
    '<a href="javascript:',
    '<img src=x oner',
    '<img src=x /oner',
    '<img src=x /onerror=alert(1)>',
    '<details open /ontoggle=alert(1)>x</details>',
    '<img src=x a/onerror=alert(1)>',
    '<script',
    '</script',
    '<thinking><img src=x onerror=alert(1)>',
    '<thinking><img src=x /onerror=alert(1)>',
  ])('keeps streaming HTML mid-state non-executable: %s', async (content) => {
    const wrapper = mount(MarkdownRender, {
      props: {
        content,
        final: false,
        customHtmlTags: ['thinking'],
        htmlPolicy: 'safe',
        batchRendering: false,
      },
    })

    await flushAll()

    expectNoExecutableMarkup(wrapper.html())
  })

  it('strips slash-prefixed, slash-separated, and framework-prefixed event/DOM-override attrs across direct and mounted paths', async () => {
    expect(sanitizeHtmlContent('<img src=x /onerror=alert(1)>')).toBe('<img src="x">')
    expect(sanitizeHtmlContent('<details open /ontoggle=alert(1)>x</details>')).toBe('<details open>x</details>')
    expect(sanitizeHtmlContent('<img src=x a/onerror=alert(1)>')).toBe('<img src="x" a>')
    expect(sanitizeHtmlContent('<div><img src=x /onerror=alert(1)></div>')).toBe('<div><img src="x"></div>')

    expect(sanitizeHtmlAttrs({
      '/onerror': 'alert(1)',
      'a/onerror': 'alert(1)',
      '.innerHTML': '<img src=x onerror=alert(1)>',
      '^onerror': 'alert(1)',
      '^href': 'javascript:alert(1)',
      'prop:innerHTML': '<img src=x onerror=alert(1)>',
      'attr:onerror': 'alert(1)',
      'on:click': 'alert(1)',
      'data-safe': '1',
      'xlink:href': '#icon',
    }, 'safe', 'a')).toEqual({
      'data-safe': '1',
      'xlink:href': '#icon',
    })

    const wrapper = mount(MarkdownRender, {
      props: {
        content: '<div .innerHTML="<img src=x onerror=alert(1)>"><img src=x ^onerror="alert(1)" /onload="alert(1)"><safe-card /></div>',
        final: true,
        customHtmlTags: ['safe-card'],
        htmlPolicy: 'safe',
        batchRendering: false,
      },
      global: {
        components: {
          'safe-card': SafeCard,
        },
      },
    })

    await flushAll()

    expectNoExecutableMarkup(wrapper.html())
    expect(wrapper.findAll('img')).toHaveLength(1)
  })

  it('strips HTML comments preceded by text or whitespace and handles HTML5 abrupt/bang comment endings', () => {
    expect(sanitizeHtmlContent('<div> <!-- <b>commented</b> --> ok</div>', 'safe')).toBe('<div>  ok</div>')
    expect(sanitizeHtmlContent('<div><!--><img src=x onerror=alert(1)>--></div>', 'safe')).toBe('<div><img src="x">--&gt;</div>')
    expect(sanitizeHtmlContent('<div><!---><img src=x onerror=alert(1)>--></div>', 'safe')).toBe('<div><img src="x">--&gt;</div>')
    expect(sanitizeHtmlContent('<div><!-- hidden --!><img src=x onerror=alert(1)></div>', 'safe')).toBe('<div><img src="x"></div>')
  })

  it('deduplicates mixed-case duplicate anchor target attributes before tabnabbing hardening', () => {
    const attrs = sanitizeHtmlAttrs({
      href: 'https://example.com',
      TARGET: '_self',
      target: '_blank',
    }, 'safe', 'a')

    expect(attrs.TARGET).toBeUndefined()
    expect(attrs.target).toBe('_blank')
    expect(attrs.rel).toContain('noopener')
    expect(attrs.rel).toContain('noreferrer')
  })

  it('preserves top-level node type and VNode key stability while streaming HTML with comments and sanitized attributes', () => {
    const md = getMarkdown()
    const doc = '<div class="card" /onclick="alert(1)">\n  <!-- <span>draft</span> -->\n  <p data-id="1">Hello world</p>\n</div>'
    let seenBlockType: string | undefined
    let firstRootVNodeKey: string | undefined

    for (let i = 2; i <= doc.length; i++) {
      const chunk = doc.slice(0, i)
      const isFinal = i === doc.length
      const nodes = parseMarkdownToStructure(chunk, md, { final: isFinal })
      if (nodes.length === 0)
        continue
      if (!seenBlockType)
        seenBlockType = nodes[0]!.type
      else
        expect(nodes[0]!.type).toBe(seenBlockType)

      const content = String((nodes[0] as any)?.content ?? '')
      if (content) {
        const vnodes = parseHtmlToVNodes(content, {}, 'safe') ?? []
        if (vnodes.length > 0 && typeof vnodes[0] === 'object' && vnodes[0] !== null) {
          expect(vnodes[0].type).toBe('div')
          if (!firstRootVNodeKey)
            firstRootVNodeKey = String(vnodes[0].key)
          else
            expect(String(vnodes[0].key)).toBe(firstRootVNodeKey)
          expectNoExecutableProps(vnodes[0].props ?? {})
        }
      }
    }

    expect(seenBlockType).toBe('html_block')
    expect(firstRootVNodeKey).toBe('ms-html-0')
  })

  it('prevents DOM property clobbering (protocol, relList, removeAttribute) and VmrContainerNode raw attr injection', async () => {
    const wrapper = mount(MarkdownRender, {
      props: {
        content: [
          'Hello <a href="mailto:alert(1)" protocol="javascript:" host="evil.example">mail</a>',
          '<a href="https://evil.example" target="_blank" rel="nofollow" relList="opener" REL="opener">tabnab</a>',
          '<div removeAttribute="1" id="clobber-box">step 1</div>',
          '',
          '::: box {".innerHTML":"<img src=x onerror=alert(1)>","^onmouseover":"alert(1)","data-ok":"yes"}',
          'inside container',
          ':::',
        ].join('\n'),
        final: false,
        htmlPolicy: 'safe',
        batchRendering: false,
      },
    })

    await flushAll()

    // Update streaming content to verify clobbered removeAttribute="1" never crashes Vue patchDOMProp
    await wrapper.setProps({
      content: [
        'Hello <a href="mailto:alert(1)" protocol="javascript:" host="evil.example">mail</a>',
        '<a href="https://evil.example" target="_blank" rel="nofollow" relList="opener" REL="opener">tabnab</a>',
        '<div removeAttribute="1" id="clobber-box">step 2</div>',
        '',
        '::: box {".innerHTML":"<img src=x onerror=alert(1)>","^onmouseover":"alert(1)","data-ok":"yes"}',
        'inside container',
        ':::',
      ].join('\n'),
      final: true,
    })

    await flushAll()

    expectNoExecutableMarkup(wrapper.html())
    const anchors = wrapper.findAll('a')
    expect(anchors.length).toBeGreaterThanOrEqual(2)
    expect(anchors[0]!.attributes('href')).toBe('mailto:alert(1)')
    expect(anchors[1]!.attributes('rel')).toContain('noopener')
    expect(anchors[1]!.attributes('rel')).toContain('noreferrer')
    expect(anchors[1]!.attributes('rel')).not.toMatch(/\bopener\b/i)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.find('.vmr-container-box').attributes('data-ok')).toBe('yes')
    expect(wrapper.find('#clobber-box').text()).toBe('step 2')

    // Custom component props like username / port must remain intact
    expect(sanitizeHtmlAttrs({ username: 'alice', port: '8080' }, 'safe', 'user-card')).toEqual({
      username: 'alice',
      port: '8080',
    })
  })

  it('keeps unquoted URLs ending with / balanced, preserves > inside quoted attributes, and avoids ^ attrs in SSR', async () => {
    expect(sanitizeHtmlContent('<a href=https://example.com/>Click me</a><p>Next</p>', 'safe')).toBe('<a href="https://example.com/">Click me</a><p>Next</p>')
    expect(sanitizeHtmlContent('<div class="spacer" /><p>Next</p>', 'safe')).toBe('<div class="spacer"></div><p>Next</p>')
    expect(sanitizeHtmlContent('<span title="a > b">x</span>', 'safe')).toBe('<span title="a &gt; b">x</span>')

    const ssrHtml = await renderToString(createSSRApp(() => h(MarkdownRender, {
      content: '<div role="note" draggable="true" removeAttribute="1">ssr ok</div>',
      final: false,
      htmlPolicy: 'safe',
    })))
    expect(ssrHtml).toContain('role="note"')
    expect(ssrHtml).toContain('draggable="true"')
    expect(ssrHtml).not.toContain('^role')
    expect(ssrHtml).not.toContain('^draggable')
    expect(ssrHtml).not.toContain('removeAttribute')
  })

  it('processes large mixed-case attribute maps in linear time', () => {
    const attrs: Record<string, string> = { DataStart: '1' }
    for (let i = 0; i < 4000; i++)
      attrs[`data-item-${i}`] = String(i)

    const start = performance.now()
    const clean = sanitizeHtmlAttrs(attrs, 'safe', 'div')
    const elapsed = performance.now() - start

    expect(clean.DataStart).toBe('1')
    expect(clean['data-item-3999']).toBe('3999')
    expect(elapsed).toBeLessThan(100)
  })
})
