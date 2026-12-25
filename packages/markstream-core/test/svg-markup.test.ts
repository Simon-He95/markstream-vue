import { describe, expect, it } from 'vitest'
import { extractRenderedSvg, sanitizeSvgElement, toSafeSvgMarkup } from '../src'

describe('shared SVG markup', () => {
  it('preserves the viewBox and renderer root class while removing executable SVG content', () => {
    const safe = toSafeSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10" onload="alert(1)"><script>alert(1)</script><a href="https://example.com"><text>Chart</text></a></svg>', 'markstream-d2-root-svg')
    const root = new DOMParser().parseFromString(safe, 'image/svg+xml').documentElement
    expect(root.getAttribute('viewBox')).toBe('0 0 20 10')
    expect(root.classList.contains('markstream-d2-root-svg')).toBe(true)
    expect(root.hasAttribute('onload')).toBe(false)
    expect(root.querySelector('script')).toBeNull()
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com')
    expect(root.textContent).toBe('Chart')
  })

  it('rejects non-SVG markup and preserves allowed image URLs', () => {
    expect(toSafeSvgMarkup('<div>Not a chart</div>')).toBe('')
    const safe = toSafeSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/image.png" /></svg>')
    expect(safe).toContain('https://example.com/image.png')
  })

  it('accepts the SVG output shapes used by the diagram renderers', () => {
    const svg = '<svg></svg>'
    expect(extractRenderedSvg(svg)).toBe(svg)
    expect(extractRenderedSvg({ svg })).toBe(svg)
    expect(extractRenderedSvg({ data: svg })).toBe(svg)
  })

  it.each([
    ['XML comment', '<!--><img src="x" onerror="alert(1)">-->'],
    ['XML processing instruction', '<?x ><img src="x" onerror="alert(1)">?>'],
    ['CDATA section', '<desc><a xmlns="http://www.w3.org/1999/xhtml"><![CDATA[x><img src="x" onerror="alert(1)">]]></a></desc>'],
    ['foreignObject iframe srcdoc', '<foreignObject><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe></foreignObject>'],
    ['foreignObject XHTML template comment breakout', '<foreignObject><template xmlns="http://www.w3.org/1999/xhtml"><!--></template><img src="x" onerror="alert(1)">--></template></foreignObject>'],
    ['SMIL set entity-decoded javascript URL', '<a href="#x"><set attributeName="href" to="&#106;avascript:alert(1)"/><text y="10">click</text></a>'],
    ['foreignObject form entity-decoded javascript action', '<foreignObject><form xmlns="http://www.w3.org/1999/xhtml" action="&#106;avascript:alert(1)"><button formaction="&#106;avascript:alert(2)">x</button></form></foreignObject>'],
    ['protocol-relative and external use href', '<use href="//evil.example/xss.svg#payload"/><a href="//evil.example/phish"><text y="10">x</text></a>'],
    ['CSS hex-escaped import', '<style>@\\69mport "https://evil.example/a.css";</style>'],
    ['XML namespace-prefixed script and iframe', '<g xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script><x:style>@import "https://evil.example/a.css";</x:style><x:set attributeName="href" to="javascript:alert(1)"/></g><foreignObject xmlns:h="http://www.w3.org/1999/xhtml"><h:iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"/><h:base href="https://evil.example/"/></foreignObject>'],
    ['desc style child-element CSS injection', '<desc><style>/*<a id="*/ @import url(https://attacker.example/x.css); /*"/>*/</style></desc>'],
    ['desc image-to-img srcset and standalone button formaction', '<desc><image srcset="//evil.example/leak.png 1x, data:image/svg+xml,&lt;svg onload=alert(1)&gt; 2x"/></desc><foreignObject><button xmlns="http://www.w3.org/1999/xhtml" form="ext" formaction="javascript:alert(1)">go</button></foreignObject>'],
    ['Unicode case-fold offset style url bypass', `<style>/*${'\u0130'.repeat(38)}*/.x{fill:url(data:image/svg+xml,&lt;svg/&gt;)/*#)*/}</style>`],
    ['style CDATA breakout', '<style><![CDATA[</style><img src="x" onerror="alert(1)">]]></style>'],
    ['CSS comment quote desync url bypass', '<style>/* url("# */ .x { background: url(data:image/svg+xml,&lt;svg onload=alert(1)/&gt;); } /* ") */</style>'],
    ['CSS string quote desync url bypass', '<style>.x { --a: "url(\'#"; background: url(data:image/svg+xml,&lt;svg onload=alert(1)/&gt;); --b: "\')"; }</style>'],
    ['XML entity CRLF + CSS hex escape & line continuation', '<style>@\\69&#13;&#10;mport "https://evil.example/a.css";</style><rect width="1" height="1" style="background:url(&quot;data:image/\\&#13;&#10;svg+xml,&lt;svg/&gt;&quot;)"/>'],
    ['CSS bare-string image-set external load', '<style>.x { background-image: image-set("https://evil.example/x.png" 1x); }</style>'],
    ['foreignObject XHTML rawtext/media tags', '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><style></style><title></title><xmp></xmp><audio src="https://evil.example/a.mp3" autoplay="autoplay"></audio></div></foreignObject>'],
  ])('does not produce executable HTML from %s when mounted via innerHTML', (_label, payload) => {
    const safe = toSafeSvgMarkup(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" />${payload}</svg>`)
    const host = document.createElement('div')
    host.innerHTML = safe

    expect(host.querySelector('rect')).toBeTruthy()
    expect(host.querySelector('img, iframe, script, base, template, form, button, input, set, animate, style, audio, video, xmp, [onerror], [onload], [srcdoc], [srcset], [action], [formaction]')).toBeNull()
    expect(safe).not.toMatch(/javascript:/i)
    expect(safe).not.toContain('//evil.example')
    expect(safe).not.toContain('data:image/svg+xml')
  })

  it('normalizes XML uppercase TARGET and REL on SVG anchors to enforce noopener noreferrer', () => {
    const safe = toSafeSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg"><a href="https://example.com" TARGET="_blank" REL="opener external"><text y="10">link</text></a></svg>')
    const host = document.createElement('div')
    host.innerHTML = safe
    const anchor = host.querySelector('a')!
    expect(anchor.getAttribute('target')).toBe('_blank')
    const relTokens = (anchor.getAttribute('rel') ?? '').split(/\s+/)
    expect(relTokens).toContain('noopener')
    expect(relTokens).toContain('noreferrer')
    expect(relTokens).toContain('external')
    expect(relTokens).not.toContain('opener')
    expect(safe).not.toContain('REL=')
    expect(safe).not.toContain('TARGET=')
  })

  it('guards live SVG elements against asynchronous <defs>/<symbol> script and event injection', () => {
    const parsed = new DOMParser().parseFromString('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'image/svg+xml')
    const svg = sanitizeSvgElement(parsed.documentElement)!
    expect(svg).toBeTruthy()

    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs')
    svg.insertBefore(defs, svg.firstChild)

    const maliciousSymbol = new DOMParser().parseFromString(
      '<symbol xmlns="http://www.w3.org/2000/svg" id="ico" onload="alert(1)"><script>alert(1)</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></div></foreignObject><circle r="4"/></symbol>',
      'image/svg+xml',
    ).documentElement
    defs.appendChild(maliciousSymbol)

    expect(svg.querySelector('script')).toBeNull()
    expect(svg.querySelector('[onload], [onerror]')).toBeNull()
    expect(svg.querySelector('circle')).toBeTruthy()
  })
})
