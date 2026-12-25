import { isUnsafeHtmlUrl, stripHtmlControlAndWhitespace } from './htmlTags'

const DISALLOWED_STYLE_PATTERNS = [/javascript:/i, /vbscript:/i, /data:text\/html/i, /expression\s*\(/i, /@import/i, /image-set\s*\(/i, /<\/style/i]
const SVG_NS = 'http://www.w3.org/2000/svg'
// The SVG is parsed as XML, while callers may insert the serialized markup as
// HTML (`innerHTML`). Comments, CDATA sections, and processing instructions
// terminate differently in HTML than in XML, so scrub non-element nodes and
// normalize CDATA sections to plain text nodes before serializing.
// Numeric constants avoid relying on a global `Node` in server DOMParser shims.
const ELEMENT_NODE = 1
const TEXT_NODE = 3
const CDATA_SECTION_NODE = 4
const FOREIGN_OBJECT_IGNORED_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'link', 'meta'])
const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'style',
  'g',
  'a',
  'defs',
  'marker',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'title',
  'desc',
  'use',
  'image',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'mask',
  'pattern',
])
const URL_LIKE_SVG_ATTRS = new Set([
  'href',
  'xlink:href',
  'src',
  'srcdoc',
  'action',
  'data',
  'formaction',
  'poster',
])
const URL_REFERENCE_SVG_ATTRS = new Set([
  'clip-path',
  'fill',
  'filter',
  'marker-end',
  'marker-mid',
  'marker-start',
  'mask',
  'stroke',
])
const RENDERABLE_SVG_TAGS = new Set([
  'circle',
  'ellipse',
  'image',
  'line',
  'path',
  'polygon',
  'polyline',
  'rect',
  'text',
  'tspan',
  'use',
])

function hasSafeSvgHref(node: Element) {
  const href = node.getAttribute('href') || node.getAttribute('xlink:href')
  return href?.startsWith('#') === true
}

function hasImageSource(node: Element) {
  return Boolean(node.getAttribute('href') || node.getAttribute('xlink:href') || node.getAttribute('src'))
}

function isRenderableSvgNode(node: Element) {
  const tag = node.nodeName.toLowerCase()

  if (tag === 'use')
    return hasSafeSvgHref(node)

  if (tag === 'image')
    return hasImageSource(node)

  if (tag === 'text' || tag === 'tspan')
    return Boolean(node.textContent?.trim())

  return RENDERABLE_SVG_TAGS.has(tag)
}

function neutralizeScriptProtocols(raw: string) {
  const compact = stripHtmlControlAndWhitespace(raw)
  if (/javascript:|vbscript:|data:text\/html/i.test(compact))
    return '#'
  return raw
    .replace(/(["'])\s*javascript:/gi, '$1#')
    .replace(/\bjavascript:/gi, '#')
    .replace(/(["'])\s*vbscript:/gi, '$1#')
    .replace(/\bvbscript:/gi, '#')
    .replace(/\bdata:text\/html/gi, '#')
}

function sanitizeSvgUrl(tagName: string, attrName: string, value: string | null | undefined) {
  const tag = tagName.toLowerCase()
  const attr = attrName.toLowerCase()
  const url = String(value ?? '').trim()
  if (!url)
    return ''

  if ((tag === 'use' || tag === 'marker' || tag === 'clippath' || tag === 'mask') && (attr === 'href' || attr === 'xlink:href'))
    return url.startsWith('#') ? url : ''

  if (tag === 'a' && (attr === 'href' || attr === 'xlink:href'))
    return isUnsafeHtmlUrl(url, { tagName: 'a', attrName: 'href' }) ? '' : url

  if (tag === 'image' && (attr === 'href' || attr === 'xlink:href' || attr === 'src'))
    return isUnsafeHtmlUrl(url, { tagName: 'img', attrName: 'src' }) ? '' : url

  if (attr === 'href' || attr === 'xlink:href')
    return url.startsWith('#') ? url : ''

  return isUnsafeHtmlUrl(url, { tagName: tag, attrName: attr }) ? '' : url
}

function decodeCssEscapeAt(input: string, slashIdx: number) {
  const nextIdx = slashIdx + 1
  if (nextIdx >= input.length)
    return { ch: '\uFFFD', next: input.length }

  const first = input[nextIdx]!
  if (first === '\n')
    return { ch: '', next: nextIdx + 1 }

  let end = nextIdx
  while (end < input.length && end - nextIdx < 6 && /[0-9a-f]/i.test(input[end]!))
    end++

  if (end > nextIdx) {
    const code = Number.parseInt(input.slice(nextIdx, end), 16)
    if (end < input.length && (input[end] === ' ' || input[end] === '\t' || input[end] === '\n'))
      end++
    if (!Number.isFinite(code) || code <= 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF))
      return { ch: '\uFFFD', next: end }
    return { ch: String.fromCodePoint(code), next: end }
  }

  return { ch: first, next: nextIdx + 1 }
}

function readDecodedCssString(input: string, quoteIdx: number) {
  const quote = input[quoteIdx]!
  let i = quoteIdx + 1
  let out = ''
  while (i < input.length) {
    const ch = input[i]!
    if (ch === '\\') {
      const esc = decodeCssEscapeAt(input, i)
      out += esc.ch
      i = esc.next
      continue
    }
    if (ch === '\n')
      return { value: out, next: i }
    if (ch === quote)
      return { value: out, next: i + 1 }
    out += ch
    i++
  }
  return { value: out, next: input.length }
}

function skipCssWhitespaceOnly(input: string, pos: number) {
  let i = pos
  while (i < input.length) {
    const ch = input[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n')
      i++
    else
      break
  }
  return i
}

function skipCssSpaceAndComments(input: string, pos: number) {
  let i = pos
  while (i < input.length) {
    const ch = input[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      i++
      continue
    }
    if (ch === '/' && input[i + 1] === '*') {
      const close = input.indexOf('*/', i + 2)
      i = close === -1 ? input.length : close + 2
      continue
    }
    break
  }
  return i
}

function isCssDigit(code: number) {
  return code >= 48 && code <= 57
}

function isCssIdentStart(code: number) {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95 /* _ */
    || code >= 0x80
}

function isCssIdentChar(code: number) {
  return isCssIdentStart(code) || isCssDigit(code) || code === 45 /* - */
}

function isValidCssEscape(input: string, idx: number) {
  return idx + 1 < input.length && input[idx] === '\\' && input[idx + 1] !== '\n'
}

function startsCssIdent(input: string, idx: number) {
  if (idx >= input.length)
    return false
  if (input[idx] === '-') {
    if (idx + 1 >= input.length)
      return false
    return isCssIdentStart(input.charCodeAt(idx + 1)) || input[idx + 1] === '-' || isValidCssEscape(input, idx + 1)
  }
  return isCssIdentStart(input.charCodeAt(idx)) || isValidCssEscape(input, idx)
}

function startsCssNumber(input: string, idx: number) {
  let p = idx
  if (input[p] === '+' || input[p] === '-')
    p++
  if (p >= input.length)
    return false
  if (isCssDigit(input.charCodeAt(p)))
    return true
  return input[p] === '.' && p + 1 < input.length && isCssDigit(input.charCodeAt(p + 1))
}

function consumeCssIdent(input: string, pos: number) {
  let i = pos
  let ident = ''
  while (i < input.length) {
    if (isValidCssEscape(input, i)) {
      const esc = decodeCssEscapeAt(input, i)
      ident += esc.ch
      i = esc.next
    }
    else if (isCssIdentChar(input.charCodeAt(i))) {
      ident += input[i++]!
    }
    else {
      break
    }
  }
  return { ident, next: i }
}

function consumeCssNumericToken(input: string, pos: number) {
  let i = pos
  if (input[i] === '+' || input[i] === '-')
    i++
  while (i < input.length && isCssDigit(input.charCodeAt(i)))
    i++
  if (input[i] === '.' && i + 1 < input.length && isCssDigit(input.charCodeAt(i + 1))) {
    i += 2
    while (i < input.length && isCssDigit(input.charCodeAt(i)))
      i++
  }
  if (input[i] === 'e' || input[i] === 'E') {
    const signOffset = input[i + 1] === '+' || input[i + 1] === '-' ? 1 : 0
    if (i + 1 + signOffset < input.length && isCssDigit(input.charCodeAt(i + 1 + signOffset))) {
      i += 2 + signOffset
      while (i < input.length && isCssDigit(input.charCodeAt(i)))
        i++
    }
  }
  let token = input.slice(pos, i)
  if (startsCssIdent(input, i)) {
    const unit = consumeCssIdent(input, i)
    token += unit.ident
    i = unit.next
  }
  else if (input[i] === '%') {
    token += '%'
    i++
  }
  return { token, next: i }
}

function tokenizeCssForSecurityScan(rawInput: string) {
  const input = rawInput.replace(/\r\n|[\r\f]/g, '\n')
  let outside = ''
  const strings: string[] = []
  const urls: string[] = []
  let i = 0

  while (i < input.length) {
    const ch = input[i]!
    if (ch === '/' && input[i + 1] === '*') {
      const close = input.indexOf('*/', i + 2)
      outside += ' '
      i = close === -1 ? input.length : close + 2
      continue
    }

    if (ch === '"' || ch === '\'') {
      const parsed = readDecodedCssString(input, i)
      strings.push(parsed.value)
      outside += '""'
      i = parsed.next
      continue
    }

    if (ch === '<' && input.startsWith('<!--', i)) {
      outside += '<!--'
      i += 4
      continue
    }

    if (ch === '#' && i + 1 < input.length && (isCssIdentChar(input.charCodeAt(i + 1)) || isValidCssEscape(input, i + 1))) {
      const hashIdent = consumeCssIdent(input, i + 1)
      outside += `#${hashIdent.ident}`
      i = hashIdent.next
      continue
    }

    if (ch === '@' && startsCssIdent(input, i + 1)) {
      const atIdent = consumeCssIdent(input, i + 1)
      outside += `@${atIdent.ident}`
      i = atIdent.next
      continue
    }

    if (startsCssNumber(input, i)) {
      const num = consumeCssNumericToken(input, i)
      outside += num.token
      i = num.next
      continue
    }

    if (ch === '-' && input.startsWith('-->', i)) {
      outside += '-->'
      i += 3
      continue
    }

    if (startsCssIdent(input, i)) {
      const parsedIdent = consumeCssIdent(input, i)
      outside += parsedIdent.ident
      i = parsedIdent.next
      if (parsedIdent.ident.toLowerCase() === 'url' && input[i] === '(') {
        outside += '('
        i = skipCssWhitespaceOnly(input, i + 1)
        const q = input[i]
        if (q === '"' || q === '\'') {
          const parsed = readDecodedCssString(input, i)
          urls.push(parsed.value)
          i = skipCssSpaceAndComments(input, parsed.next)
          if (input[i] === ')') {
            i++
            outside += ')'
          }
        }
        else {
          let rawUrl = ''
          while (i < input.length && input[i] !== ')') {
            if (isValidCssEscape(input, i)) {
              const esc = decodeCssEscapeAt(input, i)
              rawUrl += esc.ch
              i = esc.next
              continue
            }
            rawUrl += input[i]!
            i++
          }
          urls.push(rawUrl)
          if (input[i] === ')')
            i++
          outside += ')'
        }
      }
      continue
    }

    outside += ch
    i++
  }

  return { outside, strings, urls }
}

function isUnsafeSvgSrcset(value: string, tagName: string) {
  const candidates = value
    .split(',')
    .map(candidate => candidate.trim())
    .filter(Boolean)
  if (candidates.length === 0)
    return true
  return candidates.some((candidate) => {
    const url = candidate.split(/\s+/, 1)[0] ?? ''
    return !url || isUnsafeHtmlUrl(url, { tagName, attrName: 'srcset' })
  })
}

function hasUnsafeCssUrl(value: string) {
  const { urls } = tokenizeCssForSecurityScan(value)
  return urls.some((url) => {
    const rawUrl = stripHtmlControlAndWhitespace(url)
    return !rawUrl.startsWith('#')
  })
}

function hasUnsafeStyle(value: string) {
  if (/<\/style/i.test(value))
    return true
  const { outside, strings, urls } = tokenizeCssForSecurityScan(value)
  if (DISALLOWED_STYLE_PATTERNS.some(re => re.test(outside)))
    return true
  if (strings.some(str => /javascript:|vbscript:|data:text\/html|<\/style/i.test(stripHtmlControlAndWhitespace(str))))
    return true
  return urls.some((url) => {
    const rawUrl = stripHtmlControlAndWhitespace(url)
    return !rawUrl.startsWith('#')
  })
}

function hardenSvgAnchorAttrs(node: Element) {
  if ((node.localName || node.tagName).toLowerCase() !== 'a')
    return

  let isBlankTarget = false
  const relValues: string[] = []
  for (const attr of Array.from(node.attributes)) {
    const lower = attr.name.toLowerCase()
    if (lower === 'target') {
      const trimmed = attr.value.trim()
      if (trimmed.toLowerCase() === '_blank')
        isBlankTarget = true
      if (attr.name !== 'target') {
        node.removeAttribute(attr.name)
        if (trimmed)
          node.setAttribute('target', trimmed)
      }
    }
    else if (lower === 'rel') {
      relValues.push(attr.value)
      if (attr.name !== 'rel')
        node.removeAttribute(attr.name)
    }
  }

  if (!isBlankTarget) {
    if (relValues.length > 0 && !node.hasAttribute('rel')) {
      const normalizedRel = relValues.join(' ').trim()
      if (normalizedRel)
        node.setAttribute('rel', normalizedRel)
    }
    return
  }

  const relTokens = new Set(
    relValues
      .join(' ')
      .split(/\s+/)
      .map(token => token.trim())
      .filter(Boolean)
      .filter(token => token.toLowerCase() !== 'opener'),
  )
  relTokens.add('noopener')
  relTokens.add('noreferrer')
  node.setAttribute('rel', Array.from(relTokens).join(' '))
}

function parseSvgNumber(value: string | null | undefined) {
  const parsed = Number.parseFloat(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function collectForeignObjectText(root: Node, parts: string[]) {
  const stack: Node[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.nodeType === TEXT_NODE || node.nodeType === CDATA_SECTION_NODE) {
      const text = node.textContent ?? ''
      if (text)
        parts.push(text)
      continue
    }

    if (node.nodeType !== ELEMENT_NODE)
      continue

    const element = node as Element
    const tag = element.tagName.toLowerCase()
    if (FOREIGN_OBJECT_IGNORED_TAGS.has(tag))
      continue

    if (tag === 'br') {
      parts.push('\n')
      continue
    }

    let child = element.lastChild
    while (child) {
      stack.push(child)
      child = child.previousSibling
    }
  }
}

function replaceForeignObjectLabels(svgEl: SVGElement) {
  for (const node of Array.from(svgEl.querySelectorAll<Element>('foreignObject'))) {
    const parts: string[] = []
    collectForeignObjectText(node, parts)
    const lines = parts
      .join('')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
    if (!lines.length) {
      node.remove()
      continue
    }

    const width = parseSvgNumber(node.getAttribute('width'))
    const height = parseSvgNumber(node.getAttribute('height'))
    const x = parseSvgNumber(node.getAttribute('x'))
    const y = parseSvgNumber(node.getAttribute('y'))
    const text = svgEl.ownerDocument.createElementNS(SVG_NS, 'text')
    text.setAttribute('x', String(x + width / 2))
    text.setAttribute('y', String(y + height / 2))
    text.setAttribute('text-anchor', 'middle')
    text.setAttribute('dominant-baseline', 'central')

    const label = node.querySelector('.nodeLabel')
    if (label?.getAttribute('class'))
      text.setAttribute('class', label.getAttribute('class')!)

    if (lines.length === 1) {
      text.textContent = lines[0]!
    }
    else {
      const firstDy = -0.6 * (lines.length - 1)
      for (const [index, line] of lines.entries()) {
        const tspan = svgEl.ownerDocument.createElementNS(SVG_NS, 'tspan')
        tspan.setAttribute('x', String(x + width / 2))
        tspan.setAttribute('dy', index === 0 ? `${firstDy}em` : '1.2em')
        tspan.textContent = line
        text.appendChild(tspan)
      }
    }

    node.parentNode?.replaceChild(text, node)
  }
}

function scrubNonElementChildNodes(parent: Node) {
  let child = parent.firstChild
  while (child) {
    const next = child.nextSibling
    const nodeType = child.nodeType
    if (nodeType === CDATA_SECTION_NODE) {
      const ownerDocument = parent.ownerDocument
      if (ownerDocument)
        parent.replaceChild(ownerDocument.createTextNode(child.nodeValue ?? ''), child)
      else
        parent.removeChild(child)
    }
    else if (nodeType !== ELEMENT_NODE && nodeType !== TEXT_NODE) {
      parent.removeChild(child)
    }
    child = next
  }
}

function scrubSvgElement(svgEl: SVGElement) {
  replaceForeignObjectLabels(svgEl)

  const nodes = [svgEl, ...Array.from(svgEl.querySelectorAll<Element>('*'))]
  for (const node of nodes) {
    if (node !== svgEl && !node.parentNode)
      continue

    const rawTag = node.tagName
    const tag = (node.localName || rawTag).toLowerCase()
    if (
      rawTag.includes(':')
      || node.prefix != null
      || (node.namespaceURI && node.namespaceURI !== SVG_NS)
      || !ALLOWED_SVG_TAGS.has(tag)
    ) {
      node.remove()
      continue
    }

    scrubNonElementChildNodes(node)

    if (tag === 'desc' || tag === 'title') {
      while (node.firstElementChild)
        node.removeChild(node.firstElementChild)
    }

    if (tag === 'style') {
      if (node.firstElementChild !== null || hasUnsafeStyle(node.textContent ?? '')) {
        node.remove()
        continue
      }
    }

    const attrs = Array.from(node.attributes)
    for (const attr of attrs) {
      const rawName = attr.name
      const name = rawName.toLowerCase()
      const colonIdx = name.indexOf(':')
      const prefix = colonIdx === -1 ? '' : name.slice(0, colonIdx)
      const localName = attr.localName
        ? attr.localName.toLowerCase()
        : (colonIdx === -1 ? name : name.slice(colonIdx + 1))

      if (/^on/i.test(name) || /^on/i.test(localName) || localName === 'srcdoc' || localName === 'ping') {
        node.removeAttribute(rawName)
        continue
      }

      if (prefix && prefix !== 'xlink' && prefix !== 'xml' && prefix !== 'xmlns') {
        node.removeAttribute(rawName)
        continue
      }
      if (prefix === 'xmlns' && localName !== 'xlink') {
        node.removeAttribute(rawName)
        continue
      }
      if (name === 'xmlns' && tag !== 'svg' && attr.value.trim() !== SVG_NS) {
        node.removeAttribute(rawName)
        continue
      }

      if (localName === 'style' && attr.value) {
        if (hasUnsafeStyle(attr.value)) {
          node.removeAttribute(rawName)
          continue
        }
      }

      if (localName === 'srcset') {
        if (!attr.value || isUnsafeSvgSrcset(attr.value, tag))
          node.removeAttribute(rawName)
        continue
      }

      const canonicalUrlAttr = URL_LIKE_SVG_ATTRS.has(name)
        ? name
        : (URL_LIKE_SVG_ATTRS.has(localName) ? (prefix === 'xlink' && localName === 'href' ? 'xlink:href' : localName) : '')
      if (canonicalUrlAttr && attr.value) {
        const safe = sanitizeSvgUrl(tag, canonicalUrlAttr, attr.value)
        if (!safe) {
          node.removeAttribute(rawName)
          continue
        }
        if (safe !== attr.value)
          node.setAttribute(rawName, safe)
        continue
      }

      if ((URL_REFERENCE_SVG_ATTRS.has(name) || URL_REFERENCE_SVG_ATTRS.has(localName)) && attr.value && hasUnsafeCssUrl(attr.value)) {
        node.removeAttribute(rawName)
        continue
      }

      if (attr.value) {
        const neutralized = neutralizeScriptProtocols(attr.value)
        if (neutralized !== attr.value)
          node.setAttribute(rawName, neutralized)
      }
    }

    hardenSvgAnchorAttrs(node)
  }
}

/**
 * Sanitizes Mermaid SVG with DOMParser and returns a detached SVG element.
 * Returns null in non-DOM runtimes such as plain Node.js.
 */
export function toSafeSvgElement<TElement = unknown>(svg: string | null | undefined): TElement | null {
  if (typeof DOMParser === 'undefined')
    return null
  if (!svg)
    return null
  try {
    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml')
    const svgEl = parsed.documentElement
    if (!svgEl || svgEl.nodeName.toLowerCase() !== 'svg' || (svgEl.namespaceURI && svgEl.namespaceURI !== SVG_NS))
      return null
    const svgElement = svgEl as unknown as SVGElement
    scrubSvgElement(svgElement)
    if (isBrokenMermaidSvgElement(svgElement))
      return null
    return svgElement as unknown as TElement
  }
  catch {
    return null
  }
}

/**
 * Sanitizes Mermaid SVG with DOMParser.
 * Returns null in non-DOM runtimes such as plain Node.js.
 */
export function sanitizeMermaidSvg(svg: string | null | undefined): string | null {
  return toSafeSvgElement<SVGElement>(svg)?.outerHTML ?? null
}

/**
 * Sanitizes Mermaid SVG with DOMParser.
 * Returns an empty string in non-DOM runtimes such as plain Node.js.
 */
export function toSafeMermaidSvgMarkup(svg: string | null | undefined) {
  return sanitizeMermaidSvg(svg) ?? ''
}

export function isBrokenMermaidSvg(svg: string | null | undefined) {
  if (!svg)
    return true
  if (typeof DOMParser === 'undefined')
    return true

  try {
    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml')
    const svgEl = parsed.documentElement
    if (!svgEl || svgEl.nodeName.toLowerCase() !== 'svg' || (svgEl.namespaceURI && svgEl.namespaceURI !== SVG_NS))
      return true

    return isBrokenMermaidSvgElement(svgEl)
  }
  catch {
    return true
  }
}

function isBrokenMermaidSvgElement(svgEl: Element) {
  const viewBox = svgEl.getAttribute('viewBox')
  if (viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/)
    if (parts.length === 4) {
      const width = Number.parseFloat(parts[2] || '')
      const height = Number.parseFloat(parts[3] || '')
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
        return true
    }
  }

  const nodes = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))]
  let hasRenderableNode = false
  for (const node of nodes) {
    if (isRenderableSvgNode(node))
      hasRenderableNode = true
    for (const attr of Array.from(node.attributes)) {
      if (/\bNaN\b/i.test(attr.value))
        return true
      if (attr.name === 'style' && /max-width:\s*0(?:px)?/i.test(attr.value))
        return true
    }
  }

  return !hasRenderableNode
}
