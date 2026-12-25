const DISALLOWED_STYLE_RE = /javascript:|vbscript:|data:text\/html|expression\s*\(|@import|image-set\s*\(|<\/style/i
const SAFE_URL_RE = /^(?:https?:|mailto:|tel:|#|\/(?![/\\])|data:image\/(?:png|gif|jpe?g|webp);)/i
const SCRIPT_PROTO_RE = /javascript:|vbscript:|data:text\/html/i
const SVG_NS = 'http://www.w3.org/2000/svg'
const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const FORBIDDEN_TAGS = new Set('script,iframe,object,embed,applet,base,meta,link,template,form,button,input,select,textarea,animate,set,animatemotion,animatetransform,audio,video,source,track,canvas,dialog,details,math,xmp,noembed,noframes,noscript,plaintext,portal,frame,frameset,marquee,bgsound,keygen'.split(','))
const URL_ATTRS = new Set('href,xlink:href,src,action,formaction,data,poster'.split(','))
const FRAGMENT_ONLY_TAGS = new Set('use,marker,clippath,mask'.split(','))
const URL_REF_ATTRS = new Set('clip-path,fill,filter,marker-end,marker-mid,marker-start,mask,stroke'.split(','))
const GUARDED_NODES = new WeakSet<Element>()

const WS_RE = /\s+/gu

function compactValue(v: string) {
  let out = ''
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i)
    if (code <= 0x20 || (code >= 0x7F && code <= 0x9F))
      continue
    out += v[i]
  }
  return out.replace(WS_RE, '')
}

function neutralizeProtocols(raw: string) {
  return SCRIPT_PROTO_RE.test(compactValue(raw)) ? '#' : raw
}

function sanitizeUrl(tag: string, value: string | null | undefined) {
  const trimmed = value?.trim() ?? ''
  if (!trimmed)
    return ''
  const compact = compactValue(trimmed)
  if (!compact || /^\/[/\\]|data:image\/svg\+xml/i.test(compact) || SCRIPT_PROTO_RE.test(compact))
    return ''
  return FRAGMENT_ONLY_TAGS.has(tag)
    ? (compact.startsWith('#') ? trimmed : '')
    : (SAFE_URL_RE.test(compact) ? trimmed : '')
}

function readCssEscape(s: string, i: number): [string, number] {
  const n = i + 1
  if (n >= s.length)
    return ['\uFFFD', s.length]
  if (s[n] === '\n')
    return ['', n + 1]
  let e = n
  while (e < s.length && e - n < 6 && /[0-9a-f]/i.test(s[e]!))
    e++
  if (e > n) {
    const c = Number.parseInt(s.slice(n, e), 16)
    if (s[e] === ' ' || s[e] === '\t' || s[e] === '\n')
      e++
    return [!c || c > 0x10FFFF || (c >= 0xD800 && c <= 0xDFFF) ? '\uFFFD' : String.fromCodePoint(c), e]
  }
  return [s[n]!, n + 1]
}

function readCssStr(s: string, qIdx: number): [string, number] {
  const q = s[qIdx]!
  let i = qIdx + 1
  let out = ''
  while (i < s.length) {
    const ch = s[i]!
    if (ch === '\\') {
      const [c, next] = readCssEscape(s, i)
      out += c
      i = next
    }
    else if (ch === '\n') {
      return [out, i]
    }
    else if (ch === q) {
      return [out, i + 1]
    }
    else {
      out += ch
      i++
    }
  }
  return [out, s.length]
}

function skipCssOnlyWs(s: string, i: number) {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n'))
    i++
  return i
}

function skipCssWs(s: string, i: number) {
  while (i < s.length) {
    const ch = s[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      i++
    }
    else if (ch === '/' && s[i + 1] === '*') {
      const c = s.indexOf('*/', i + 2)
      i = c === -1 ? s.length : c + 2
    }
    else {
      break
    }
  }
  return i
}

function isCssDigit(c: number) {
  return c >= 48 && c <= 57
}

function isCssIdentStart(c: number) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80
}

function isCssIdentChar(c: number) {
  return isCssIdentStart(c) || isCssDigit(c) || c === 45
}

function isValidCssEscape(s: string, idx: number) {
  return idx + 1 < s.length && s[idx] === '\\' && s[idx + 1] !== '\n'
}

function startsCssIdent(s: string, idx: number) {
  if (idx >= s.length)
    return false
  if (s[idx] === '-')
    return idx + 1 < s.length && (isCssIdentStart(s.charCodeAt(idx + 1)) || s[idx + 1] === '-' || isValidCssEscape(s, idx + 1))
  return isCssIdentStart(s.charCodeAt(idx)) || isValidCssEscape(s, idx)
}

function startsCssNumber(s: string, idx: number) {
  let p = idx
  if (s[p] === '+' || s[p] === '-')
    p++
  if (p >= s.length)
    return false
  return isCssDigit(s.charCodeAt(p)) || (s[p] === '.' && p + 1 < s.length && isCssDigit(s.charCodeAt(p + 1)))
}

function consumeCssIdent(s: string, pos: number): [string, number] {
  let i = pos
  let ident = ''
  while (i < s.length) {
    if (isValidCssEscape(s, i)) {
      let c: string
      ;[c, i] = readCssEscape(s, i)
      ident += c
    }
    else if (isCssIdentChar(s.charCodeAt(i))) {
      ident += s[i++]!
    }
    else {
      break
    }
  }
  return [ident, i]
}

function consumeCssNumber(s: string, pos: number): [string, number] {
  let i = pos
  if (s[i] === '+' || s[i] === '-')
    i++
  while (i < s.length && isCssDigit(s.charCodeAt(i)))
    i++
  if (s[i] === '.' && i + 1 < s.length && isCssDigit(s.charCodeAt(i + 1))) {
    i += 2
    while (i < s.length && isCssDigit(s.charCodeAt(i)))
      i++
  }
  if (s[i] === 'e' || s[i] === 'E') {
    const sign = s[i + 1] === '+' || s[i + 1] === '-' ? 1 : 0
    if (i + 1 + sign < s.length && isCssDigit(s.charCodeAt(i + 1 + sign))) {
      i += 2 + sign
      while (i < s.length && isCssDigit(s.charCodeAt(i)))
        i++
    }
  }
  let tok = s.slice(pos, i)
  if (startsCssIdent(s, i)) {
    let u: string
    ;[u, i] = consumeCssIdent(s, i)
    tok += u
  }
  else if (s[i] === '%') {
    tok += '%'
    i++
  }
  return [tok, i]
}

function scanCss(raw: string) {
  const s = raw.replace(/\r\n|[\r\f]/g, '\n')
  let out = ''
  const strs: string[] = []
  const urls: string[] = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]!
    if (ch === '/' && s[i + 1] === '*') {
      const c = s.indexOf('*/', i + 2)
      out += ' '
      i = c === -1 ? s.length : c + 2
      continue
    }
    if (ch === '"' || ch === '\'') {
      const [val, next] = readCssStr(s, i)
      strs.push(val)
      out += '""'
      i = next
      continue
    }
    if (ch === '<' && s.startsWith('<!--', i)) {
      out += '<!--'
      i += 4
      continue
    }
    if (ch === '#' && i + 1 < s.length && (isCssIdentChar(s.charCodeAt(i + 1)) || isValidCssEscape(s, i + 1))) {
      let id: string
      ;[id, i] = consumeCssIdent(s, i + 1)
      out += `#${id}`
      continue
    }
    if (ch === '@' && startsCssIdent(s, i + 1)) {
      let id: string
      ;[id, i] = consumeCssIdent(s, i + 1)
      out += `@${id}`
      continue
    }
    if (startsCssNumber(s, i)) {
      let tok: string
      ;[tok, i] = consumeCssNumber(s, i)
      out += tok
      continue
    }
    if (ch === '-' && s.startsWith('-->', i)) {
      out += '-->'
      i += 3
      continue
    }
    if (startsCssIdent(s, i)) {
      let ident: string
      ;[ident, i] = consumeCssIdent(s, i)
      out += ident
      if (ident.toLowerCase() === 'url' && s[i] === '(') {
        out += '('
        i = skipCssOnlyWs(s, i + 1)
        if (s[i] === '"' || s[i] === '\'') {
          const [val, next] = readCssStr(s, i)
          urls.push(val)
          i = skipCssWs(s, next)
          if (s[i] === ')') {
            i++
            out += ')'
          }
        }
        else {
          let u = ''
          while (i < s.length && s[i] !== ')') {
            if (isValidCssEscape(s, i)) {
              let ec: string
              ;[ec, i] = readCssEscape(s, i)
              u += ec
            }
            else {
              u += s[i++]!
            }
          }
          urls.push(u)
          if (s[i] === ')')
            i++
          out += ')'
        }
      }
      continue
    }
    out += ch
    i++
  }
  return { out, strs, urls }
}

function isUnsafeCssUrlItem(u: string) {
  const c = compactValue(u)
  return Boolean(c && !c.startsWith('#') && !SAFE_URL_RE.test(c))
}

function hasUnsafeCssUrl(v: string) {
  return scanCss(v).urls.some(isUnsafeCssUrlItem)
}

function hasUnsafeStyle(v: string) {
  if (/<\/style/i.test(v))
    return true
  const { out, strs, urls } = scanCss(v)
  return DISALLOWED_STYLE_RE.test(out)
    || strs.some(s => /javascript:|vbscript:|data:text\/html|<\/style/i.test(compactValue(s)))
    || urls.some(isUnsafeCssUrlItem)
}

function isUnsafeSrcset(value: string) {
  const parts = value.split(',').map(c => c.trim()).filter(Boolean)
  return !parts.length || parts.some((part) => {
    const c = compactValue(part.split(/\s+/, 1)[0] ?? '')
    return !c || /^\/[/\\]|^data:/i.test(c) || !/^(?:https?:|\/|#)/i.test(c)
  })
}

function hardenAnchorAttrs(node: Element) {
  if ((node.localName || node.tagName).toLowerCase() !== 'a')
    return
  let isBlank = false
  const rels: string[] = []
  for (const attr of Array.from(node.attributes)) {
    const low = attr.name.toLowerCase()
    if (low === 'target') {
      const t = attr.value.trim()
      if (t.toLowerCase() === '_blank')
        isBlank = true
      if (attr.name !== 'target') {
        node.removeAttribute(attr.name)
        if (t)
          node.setAttribute('target', t)
      }
    }
    else if (low === 'rel') {
      rels.push(attr.value)
      if (attr.name !== 'rel')
        node.removeAttribute(attr.name)
    }
  }
  if (!isBlank) {
    const joined = rels.join(' ').trim()
    if (joined && !node.hasAttribute('rel'))
      node.setAttribute('rel', joined)
    return
  }
  const tokens = new Set(rels.join(' ').split(/\s+/).filter(t => t && t.toLowerCase() !== 'opener'))
  tokens.add('noopener')
  tokens.add('noreferrer')
  node.setAttribute('rel', Array.from(tokens).join(' '))
}

function scrubSvgElement(svgEl: Element): boolean {
  let rootRemoved = false
  for (const node of [svgEl, ...Array.from(svgEl.querySelectorAll<Element>('*'))]) {
    if (node !== svgEl && !node.parentNode)
      continue
    const rawTag = node.tagName
    const tag = (node.localName || rawTag).toLowerCase()
    const ns = node.namespaceURI
    if (
      rawTag.includes(':')
      || node.prefix != null
      || (ns && ns !== SVG_NS && ns !== XHTML_NS)
      || FORBIDDEN_TAGS.has(tag)
      || (ns === XHTML_NS && (tag === 'style' || tag === 'title' || tag === 'desc'))
    ) {
      if (node === svgEl)
        rootRemoved = true
      node.remove()
      continue
    }

    let child = node.firstChild
    while (child) {
      const next = child.nextSibling
      if (child.nodeType === 4) {
        const doc = node.ownerDocument
        if (doc)
          node.replaceChild(doc.createTextNode(child.nodeValue ?? ''), child)
        else
          node.removeChild(child)
      }
      else if (child.nodeType !== 1 && child.nodeType !== 3) {
        node.removeChild(child)
      }
      child = next
    }

    if (tag === 'desc' || tag === 'title') {
      while (node.firstElementChild)
        node.removeChild(node.firstElementChild)
    }
    if (tag === 'style' && (node.firstElementChild !== null || hasUnsafeStyle(node.textContent ?? ''))) {
      node.remove()
      continue
    }

    for (const attr of Array.from(node.attributes)) {
      const rawName = attr.name
      const low = rawName.toLowerCase()
      const idx = low.indexOf(':')
      const prefix = idx === -1 ? '' : low.slice(0, idx)
      const local = attr.localName ? attr.localName.toLowerCase() : (idx === -1 ? low : low.slice(idx + 1))

      if (
        /^on/i.test(low)
        || /^on/i.test(local)
        || local === 'srcdoc'
        || local === 'ping'
        || (prefix && prefix !== 'xlink' && prefix !== 'xml' && prefix !== 'xmlns')
        || (prefix === 'xmlns' && local !== 'xlink')
        || (local === 'style' && attr.value && hasUnsafeStyle(attr.value))
        || (local === 'srcset' && (!attr.value || isUnsafeSrcset(attr.value)))
      ) {
        node.removeAttribute(rawName)
        continue
      }

      if ((URL_ATTRS.has(low) || URL_ATTRS.has(local)) && attr.value) {
        const safe = sanitizeUrl(tag, attr.value)
        if (!safe)
          node.removeAttribute(rawName)
        else if (safe !== attr.value)
          node.setAttribute(rawName, safe)
        continue
      }

      if ((URL_REF_ATTRS.has(low) || URL_REF_ATTRS.has(local)) && attr.value && hasUnsafeCssUrl(attr.value)) {
        node.removeAttribute(rawName)
        continue
      }

      if (attr.value) {
        const safe = neutralizeProtocols(attr.value)
        if (safe !== attr.value)
          node.setAttribute(rawName, safe)
      }
    }

    hardenAnchorAttrs(node)
  }
  return !rootRemoved
}

function sanitizeInserted(parent: Element, child: Node | null | undefined): Node | null {
  if (!child)
    return null
  if (child.nodeType === 1)
    return sanitizeSvgElement(child as Element)
  if (child.nodeType === 4)
    return parent.ownerDocument ? parent.ownerDocument.createTextNode(child.nodeValue ?? '') : null
  return child.nodeType === 3 ? child : null
}

export function sanitizeSvgElement<T extends Element>(svgEl: T | null | undefined): T | null {
  if (!svgEl || !scrubSvgElement(svgEl))
    return null
  for (const target of [svgEl as Element, ...Array.from(svgEl.querySelectorAll<Element>('defs'))]) {
    if (GUARDED_NODES.has(target))
      continue
    GUARDED_NODES.add(target)
    const origAppend = target.appendChild
    const origInsert = target.insertBefore
    target.appendChild = function <N extends Node>(c: N): N {
      const s = sanitizeInserted(target, c)
      if (s)
        origAppend.call(this, s)
      return c
    }
    target.insertBefore = function <N extends Node>(c: N, ref: Node | null): N {
      const s = sanitizeInserted(target, c)
      if (s)
        origInsert.call(this, s, ref)
      return c
    }
  }
  return svgEl
}

export function toSafeSvgMarkup(svg: string | null | undefined, rootClassName?: string) {
  if (typeof DOMParser === 'undefined' || !svg)
    return ''
  try {
    const svgEl = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
    if (
      !svgEl
      || (svgEl.localName || svgEl.nodeName).toLowerCase() !== 'svg'
      || svgEl.nodeName.includes(':')
      || (svgEl.namespaceURI && svgEl.namespaceURI !== SVG_NS)
      || !scrubSvgElement(svgEl)
    ) {
      return ''
    }
    if (rootClassName)
      svgEl.classList.add(rootClassName)
    return svgEl.outerHTML
  }
  catch {
    return ''
  }
}

export function extractRenderedSvg(renderResult: any) {
  if (!renderResult)
    return ''
  if (typeof renderResult === 'string')
    return renderResult
  if (typeof renderResult.svg === 'string')
    return renderResult.svg
  return typeof renderResult.data === 'string' ? renderResult.data : ''
}
