/**
 * @vitest-environment jsdom
 */

import { mount } from '@vue/test-utils'
import { normalizeShikiLanguage, toSafeSvgMarkup } from 'markstream-core'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getMarkdown, isUnsafeHtmlUrl, parseMarkdownToStructure, sanitizeHtmlAttrs, sanitizeHtmlContent, toSafeMermaidSvgMarkup } from 'stream-markdown-parser'
import { describe, expect, it } from 'vitest'
import { renderMarkdownToHtml as renderAngularHtml, renderMarkdownNodeToHtml as renderAngularNodeToHtml } from '../../packages/markstream-angular/src/renderMarkdownHtml'
import { HtmlBlockNode as ReactHtmlBlockNode } from '../../packages/markstream-react/src/components/HtmlBlockNode/HtmlBlockNode'
import { HtmlInlineNode as ReactHtmlInlineNode } from '../../packages/markstream-react/src/components/HtmlInlineNode/HtmlInlineNode'
import { NodeRenderer as ReactServerMarkdownRender } from '../../packages/markstream-react/src/server'
import { renderMarkdownToHtml as renderSolidHtml } from '../../packages/markstream-solid/src/renderMarkdownHtml'
import { parseNestedMarkdownToNodes } from '../../packages/markstream-svelte/src/parseNestedMarkdownToNodes'
import { renderMarkdownToHtml as renderSvelteHtml } from '../../packages/markstream-svelte/src/renderMarkdownHtml'
import { renderNestedMarkdownToHtml as renderVue2NestedHtml } from '../../packages/markstream-vue2/src/utils/nestedHtml'
import { disableInfographic, enableInfographic } from '../../src/components/InfographicBlockNode/infographic'
import InfographicBlockNode from '../../src/components/InfographicBlockNode/InfographicBlockNode.vue'
import MarkdownRender from '../../src/components/NodeRenderer'
import { resolveFromTheme } from '../../src/icon-themes/registry'
import { parseHtmlToVNodes } from '../../src/utils/htmlRenderer'
import { normalizeLanguageIdentifier } from '../../src/utils/languageIcon'
import { flushAll } from '../setup/flush-all'

describe('proactive security audit hardening regressions', () => {
  it('enforces htmlPolicy and allowHtml inside customHtmlTags fragments and prevents code-fence tag desync', () => {
    const customPayload = '<thinking>\n<form action="https://evil.example"><input name="pw"></form>\n</thinking>'

    for (const render of [renderSvelteHtml, renderAngularHtml, renderSolidHtml]) {
      const safeOut = render({
        content: customPayload,
        customHtmlTags: ['thinking'],
        htmlPolicy: 'safe',
      })
      expect(safeOut).not.toMatch(/<form\b/i)
      expect(safeOut).not.toMatch(/<input\b/i)

      const disabledOut = render({
        content: customPayload,
        customHtmlTags: ['thinking'],
        allowHtml: false,
      })
      expect(disabledOut).not.toMatch(/<form\b/i)
      expect(disabledOut).not.toMatch(/<input\b/i)
    }

    const vue2Out = renderVue2NestedHtml(
      { content: '<form action="https://evil.example"><input></form>' },
      { allowHtml: false, htmlPolicy: 'escape' },
    )
    expect(vue2Out).not.toMatch(/<form\b/i)
    expect(vue2Out).toContain('&lt;form')

    const codeFenceDesyncMd = [
      '```html',
      '<thinking>',
      'FAKE_FROM_FENCE <script>alert(1)</script>',
      '</thinking>',
      '```',
      '',
      '`<thinking>FAKE_INLINE</thinking>`',
      '',
      '<!-- <thinking>FAKE_COMMENT</thinking> -->',
      '',
      '<thinking>',
      'REAL_THINKING_BODY',
      '</thinking>',
    ].join('\n')

    const svelteOut = renderSvelteHtml({
      content: codeFenceDesyncMd,
      customHtmlTags: ['thinking'],
      htmlPolicy: 'safe',
    })
    const host = document.createElement('div')
    host.innerHTML = svelteOut
    const thinkingEl = host.querySelector('[data-markstream-custom-tag="thinking"]')
    expect(thinkingEl?.textContent?.trim()).toBe('REAL_THINKING_BODY')
    expect(host.querySelector('script')).toBeNull()
  })

  it('clamps table_cell align values, blocks unsafe blockquote cite URLs, and sanitizes heading attrs', async () => {
    const tableCellHtml = renderAngularNodeToHtml({
      type: 'table_cell',
      align: 'left; position:fixed; inset:0; background:url(javascript:alert(1))',
      children: [{ type: 'text', content: 'cell', raw: 'cell' }],
      raw: 'cell',
    } as any)
    expect(tableCellHtml).toBe('<td>cell</td>')

    const wrapper = mount(MarkdownRender, {
      props: {
        nodes: [
          {
            type: 'blockquote',
            cite: 'javascript:alert(1)',
            children: [{ type: 'paragraph', children: [{ type: 'text', content: 'quote', raw: 'quote' }], raw: 'quote' }],
            raw: '> quote',
          },
          {
            type: 'heading',
            level: 99,
            text: 'Title',
            attrs: {
              'id': 'safe-heading',
              'style': 'position: fixed; inset: 0',
              '.innerHTML': '<img src=x onerror=alert(1)>',
              'onclick': 'alert(1)',
            },
            children: [{ type: 'text', content: 'Title', raw: 'Title' }],
            raw: '# Title',
          },
        ] as any,
        final: true,
        htmlPolicy: 'safe',
        batchRendering: false,
      },
    })

    await flushAll()

    const blockquote = wrapper.find('blockquote')
    expect(blockquote.attributes('cite')).toBeUndefined()

    const heading = wrapper.find('h6')
    expect(heading.exists()).toBe(true)
    expect(heading.attributes('id')).toBe('safe-heading')
    expect(heading.attributes('style')).toBeUndefined()
    expect(heading.attributes('onclick')).toBeUndefined()
    expect(wrapper.find('img').exists()).toBe(false)
    wrapper.unmount()
  })

  it('neutralizes Object.prototype collisions (constructor, __proto__, toString) across language, HTML, URL, and container paths', async () => {
    expect(normalizeLanguageIdentifier('constructor')).toBe('constructor')
    expect(normalizeLanguageIdentifier('toString')).toBe('tostring')
    expect(normalizeShikiLanguage('constructor')).toBe('constructor')
    expect(resolveFromTheme('constructor')).toBeUndefined()
    expect(isUnsafeHtmlUrl('https://example.com/?x=&constructor;')).toBe(false)

    const vnodes = parseHtmlToVNodes('<constructor>hello</constructor>', {}, 'safe')
    expect(vnodes).toBeTruthy()

    const md = getMarkdown()
    const containerNodes = parseMarkdownToStructure(
      '::: card {"__proto__":{"polluted":true},"constructor":"bad","safe":"ok"}\nhello\n:::',
      md,
      { final: true },
    )
    const card = containerNodes[0] as any
    expect(card.type).toBe('vmr_container')
    expect(Object.getPrototypeOf(card.attrs)).toBe(Object.prototype)
    expect(({} as any).polluted).toBeUndefined()
    expect(card.attrs.safe).toBe('ok')
    expect(Object.prototype.hasOwnProperty.call(card.attrs, '__proto__')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(card.attrs, 'constructor')).toBe(false)

    const wrapper = mount(MarkdownRender, {
      props: {
        content: '<constructor>inline</constructor>',
        final: true,
        htmlPolicy: 'safe',
        batchRendering: false,
      },
    })
    await flushAll()
    expect(wrapper.text()).toContain('inline')
    wrapper.unmount()
  })

  it('isolates customMarkdownIt instances and avoids re-applying mutating plugins on cached renders', () => {
    let applyCount = 0
    const customPlugin = (md: any) => {
      applyCount++
      return md
    }

    parseNestedMarkdownToNodes({ content: '**bold**' }, { cacheKey: 'iso-test', customMarkdownIt: customPlugin })
    parseNestedMarkdownToNodes({ content: '**bold 2**' }, { cacheKey: 'iso-test', customMarkdownIt: customPlugin })
    expect(applyCount).toBe(1)
  })

  it('sanitizes InfographicBlockNode rendered SVG before DOM attachment and renders error messages as plain text', async () => {
    class MockInfographic {
      private container: HTMLElement
      private listeners = new Map<string, Array<(arg?: any) => void>>()

      constructor(opts: { container: HTMLElement }) {
        this.container = opts.container
      }

      on(event: string, fn: (arg?: any) => void) {
        const list = this.listeners.get(event) ?? []
        list.push(fn)
        this.listeners.set(event, list)
      }

      render(source: string) {
        if (source.includes('TRIGGER_ERROR')) {
          for (const fn of this.listeners.get('error') ?? [])
            fn(new Error('<img src=x onerror=alert(1)>'))
          return
        }
        const parsed = new DOMParser().parseFromString(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" onload="alert(1)"><script>alert(1)</script><defs><symbol id="s"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></div></foreignObject><circle r="5"/></symbol></defs><use href="#s"/></svg>',
          'image/svg+xml',
        ).documentElement
        this.container.replaceChildren(parsed)
        for (const fn of this.listeners.get('rendered') ?? [])
          fn()
      }

      destroy() {}
    }

    enableInfographic(() => MockInfographic as any)
    try {
      const okWrapper = mount(InfographicBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'infographic',
            code: 'infographic list-row-simple-horizontal-arrow',
            raw: '```infographic\ninfographic list-row-simple-horizontal-arrow\n```',
          },
          loading: false,
        } as any,
      })
      await flushAll()
      for (const btn of okWrapper.findAll('button')) {
        if (btn.text().toLowerCase().includes('preview'))
          await btn.trigger('click')
      }
      await flushAll()

      expect(okWrapper.find('svg').exists()).toBe(true)
      expect(okWrapper.find('script').exists()).toBe(false)
      expect(okWrapper.html()).not.toContain('onerror=')
      expect(okWrapper.html()).not.toContain('onload=')
      okWrapper.unmount()

      const errWrapper = mount(InfographicBlockNode, {
        props: {
          node: {
            type: 'code_block',
            language: 'infographic',
            code: 'TRIGGER_ERROR',
            raw: '```infographic\nTRIGGER_ERROR\n```',
          },
          loading: false,
        } as any,
      })
      await flushAll()
      for (const btn of errWrapper.findAll('button')) {
        if (btn.text().toLowerCase().includes('preview'))
          await btn.trigger('click')
      }
      await flushAll()

      expect(errWrapper.text()).toContain('<img src=x onerror=alert(1)>')
      expect(errWrapper.find('img').exists()).toBe(false)
      errWrapper.unmount()
    }
    finally {
      disableInfographic()
    }
  })

  it('handles lone UTF-16 surrogates without URIError and processes adversarial parser inputs in linear time without stack overflow', () => {
    const md = getMarkdown()
    expect(() => md.render('```js\n\uD800\n```')).not.toThrow()
    expect(() => parseMarkdownToStructure('<details>\n\n```js\n\uD800\n```\n</details>', md, { final: true })).not.toThrow()
    expect(() => parseMarkdownToStructure('[link](https://example.com/\uD800)', md, { final: true })).not.toThrow()

    const customMd = getMarkdown('perf-custom', { customHtmlTags: ['thinking'] })
    const start = performance.now()

    // 1. Former O(2^n) inline nested custom tags (k=28 would previously take >100s)
    expect(parseMarkdownToStructure(`x ${'<thinking>'.repeat(28)}`, customMd, { final: false }).length).toBeGreaterThan(0)
    expect(parseMarkdownToStructure(`x ${'<thinking>'.repeat(28)}${'</thinking>'.repeat(28)}`, customMd, { final: true }).length).toBeGreaterThan(0)

    // 2. Former stack overflows on deep containers, closed HTML wrappers, and inline HTML
    expect(() => parseMarkdownToStructure(':::box\n'.repeat(1500), md, { final: false })).not.toThrow()
    expect(() => parseMarkdownToStructure(`${'<section>\n# a\n'.repeat(600)}${'</section>\n'.repeat(600)}`, md, { final: true })).not.toThrow()
    expect(() => parseMarkdownToStructure(`<b>${'<b>'.repeat(1500)}x${'</b>'.repeat(1501)}`, md, { final: true })).not.toThrow()

    // 3. Former O(n^2) regex & substring scans
    expect(parseMarkdownToStructure(`    ${'a'.repeat(16384)}`, md, { final: true }).length).toBe(1)
    expect(parseMarkdownToStructure('<foo>'.repeat(4000), md, { final: false }).length).toBe(1)
    expect(parseMarkdownToStructure(`<thinking>${' '.repeat(24000)}x`, customMd, { final: false }).length).toBe(1)
    expect(parseMarkdownToStructure(`x <thinking/>${'<b '.repeat(8000)}`, customMd, { final: false }).length).toBe(1)
    expect(parseMarkdownToStructure(`${'</thinking>[^a '.repeat(2000)}`, customMd, { final: false }).length).toBeGreaterThan(0)
    expect(parseMarkdownToStructure('a * '.repeat(6000), md, { final: false }).length).toBe(1)
    expect(parseMarkdownToStructure('*[a]'.repeat(6000), md, { final: true }).length).toBe(1)
    expect(parseMarkdownToStructure(`$\\operatorname{span}{${'{a}'.repeat(4000)}x$`, md, { final: true }).length).toBe(1)
    expect(parseMarkdownToStructure(`${'!['.repeat(3000)}${']'.repeat(3000)}x`, md, { final: true }).length).toBe(1)

    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(1500)
  })

  it('blocks CSS Syntax Level 3 url(#/*) comment desync, unescaped-newline bad-string desync, and non-url function desync in SVG sanitizers', () => {
    const pocUnquotedUrlComment = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.a { fill: url(#/*); } @import "https://evil.example/a.css"; .b { background: url(data:image/svg+xml,&lt;svg onload=alert(1)/&gt;); background-image: image-set("https://evil.example/x.png" 1x); --c: (*/); }</style><rect class="a" width="10" height="10"/></svg>`
    const pocLeadingCommentUrl = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.a { fill: url(/* ); } @import "https://evil.example/a.css"; .b { --c: ( */ #safe); }</style><rect class="a" width="10" height="10"/></svg>`
    const pocBadStringNewline = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@x "\n; @import "https://evil.example/a.css";\n.b { background: url(data:image/svg+xml,&lt;svg onload=alert(1)/&gt;); --c: "; }</style><rect class="b" width="10" height="10"/></svg>`
    const pocNonUrlIdentDesync = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.a { --x: myurl(a "/*)"); } @import "https://evil.example/a.css"; .b { --y: "*/"; } .c { --z: url\\(a "/*)"); } @import "https://evil.example/b.css"; .d { --w: "*/"; }</style><rect width="10" height="10"/></svg>`
    const pocAtHashEscapedUrlDesync = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@url(# "a)"); @import 'https://evil.example/a.css'; .b { background: url('data:image/svg+xml,&lt;svg onload=alert(1)/&gt;'); background-image: image-set('https://evil.example/x.png' 1x); --c: "b"; }</style><rect class="b" width="10" height="10"/></svg>`
    const pocHashAndEscapedPunctUrlDesync = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@x #url(# "a)"); @y \\:url(# "a)"); @z 5url(# "a)"); @import 'https://evil.example/a.css'; .b { --c: "b"; }</style><rect width="10" height="10"/></svg>`
    const pocCdoCdcUrlCommentDesync = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style><!--url(/* ); } @import "https://evil.example/a.css"; .b { --c: ( */ #safe); -->url(/* ); } @import "https://evil.example/b.css"; .d { --e: ( */ #safe);</style><rect width="10" height="10"/></svg>`

    for (const payload of [pocUnquotedUrlComment, pocLeadingCommentUrl, pocBadStringNewline, pocNonUrlIdentDesync, pocAtHashEscapedUrlDesync, pocHashAndEscapedPunctUrlDesync, pocCdoCdcUrlCommentDesync]) {
      for (const sanitize of [toSafeMermaidSvgMarkup, toSafeSvgMarkup]) {
        const out = sanitize(payload)
        expect(out).not.toContain('@import')
        expect(out).not.toContain('evil.example')
        expect(out).not.toContain('image-set')
        expect(out).not.toContain('data:image/svg+xml')
      }
    }
  })

  it('prevents Object.prototype (<constructor>) crashes in React HtmlInlineNode, HtmlBlockNode, and SSR, and guards hydrateCustomTagContent quote/comment desync', () => {
    const emptyCtx = {
      customId: 'proto-test',
      htmlPolicy: 'safe' as const,
      htmlComponents: {},
      streamingComponents: {},
      customComponents: {},
    } as any

    expect(() => renderToStaticMarkup(
      React.createElement(ReactHtmlInlineNode as any, {
        node: { type: 'html_inline', content: '<span><constructor>inline</constructor></span>' },
        ctx: emptyCtx,
      }),
    )).not.toThrow()

    expect(() => renderToStaticMarkup(
      React.createElement(ReactHtmlBlockNode as any, {
        node: {
          type: 'html_block',
          tag: 'CONSTRUCTOR',
          content: '<constructor><p>x</p></constructor>',
          children: [{ type: 'paragraph', raw: 'x', children: [{ type: 'text', content: 'x', raw: 'x' }] }],
        },
        ctx: { ...emptyCtx, htmlPolicy: 'trusted' },
        renderNode: () => React.createElement('p', null, 'x'),
      }),
    )).not.toThrow()

    expect(() => renderToStaticMarkup(
      React.createElement(ReactServerMarkdownRender as any, {
        content: '<constructor>\n\nHello\n\n</constructor>',
        htmlPolicy: 'trusted',
        final: true,
      }),
    )).not.toThrow()

    // Quoted `>` inside custom tag attributes and HTML5 abrupt `<!-->` comment before fence
    const quotedBreakout = `<thinking title="1 > 0 && <a href='https://evil.example'>Click</a>">Real</thinking>`
    const abruptCommentFence = `<!-->\n\`\`\`html -->\n<thinking><a href="https://evil.example">FROM_CODE_FENCE</a></thinking>\n\`\`\`\n<thinking>REAL_BODY</thinking>`
    for (const render of [renderSvelteHtml, renderAngularHtml, renderSolidHtml]) {
      const out1 = render({ content: quotedBreakout, customHtmlTags: ['thinking'], final: true })
      expect(out1).toContain('Real')
      expect(out1).not.toContain('href="https://evil.example"')

      const out2 = render({ content: abruptCommentFence, customHtmlTags: ['thinking'], final: true })
      expect(out2).toContain('REAL_BODY')
      expect(out2).not.toContain('href="https://evil.example"')
    }

    // Unquoted `=` + `'` inside href does not truncate subsequent HTML, and uppercase TARGET normalizes
    const unquotedEqQuote = sanitizeHtmlContent(`<a href=https://example.com?q='test>Link</a><p>After</p>`, 'safe')
    expect(unquotedEqQuote).toContain('Link</a>')
    expect(unquotedEqQuote).toContain('<p>After</p>')
    expect(sanitizeHtmlAttrs({ href: '/local', TARGET: '_blank' }, 'safe', 'a')).toEqual({
      href: '/local',
      target: '_blank',
      rel: 'noopener noreferrer',
    })

    // Streaming mid-state trailing backslash parity after non-opening `*`
    const md = getMarkdown()
    const midNodes = parseMarkdownToStructure('a * b\\', md, { final: false }) as any[]
    expect(midNodes[0]?.children?.[0]?.content).toBe('a * b')
  })
})
