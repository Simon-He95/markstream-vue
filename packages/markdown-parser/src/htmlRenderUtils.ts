import {
  BLOCKED_HTML_TAGS,
  DANGEROUS_HTML_ATTRS,
  EXTENDED_STANDARD_HTML_TAGS,
  isUnsafeHtmlUrl,
  URL_HTML_ATTRS,
  VOID_HTML_TAGS,
} from './htmlTags'

export type HtmlPolicy = 'escape' | 'safe' | 'trusted'
export type HtmlPropValue = string | number | boolean

export interface HtmlToken {
  type: 'text' | 'tag_open' | 'tag_close' | 'self_closing'
  tagName?: string
  attrs?: Record<string, string>
  content?: string
}

const HTML_TOKEN_TAG_NAME_RE = /^([a-z][\w-]*)(?=[\t\n\f\r />]|$)/i

const SAFE_BLOCKED_HTML_TAGS = new Set<string>([
  ...BLOCKED_HTML_TAGS,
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
])

export const SAFE_ALLOWED_HTML_TAGS = new Set<string>([
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'caption',
  'code',
  'col',
  'colgroup',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'picture',
  'pre',
  's',
  'small',
  'source',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
])

function hasOwn(obj: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function getString(value: unknown): string {
  return typeof value === 'string'
    ? value
    : value == null
      ? ''
      : String(value)
}

const SAFE_HTML_ATTR_NAME_RE = /^[a-z_][\w.-]*$/i
const SAFE_XML_NAMESPACE_ATTR_RE = /^(?:xml:(?:lang|space)|xmlns(?::xlink)?|xlink:(?:href|title|type|role|arcrole|show|actuate))$/i
const HYPERLINK_CLOBBERING_ATTRS = new Set<string>([
  'protocol',
  'host',
  'hostname',
  'pathname',
  'port',
  'search',
  'hash',
  'username',
  'password',
  'origin',
  'text',
])

function isEventHandlerAttrName(value: string): boolean {
  return value.length >= 2
    && (value.charCodeAt(0) | 32) === 111
    && (value.charCodeAt(1) | 32) === 110
}

function isSafeAttrName(value: string): boolean {
  if (!value || isEventHandlerAttrName(value))
    return false
  if (hasOwn(Object.prototype as unknown as Record<string, unknown>, value))
    return false
  return SAFE_HTML_ATTR_NAME_RE.test(value) || SAFE_XML_NAMESPACE_ATTR_RE.test(value)
}

function escapeHtml(value: unknown): string {
  return getString(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeAttr(value: unknown): string {
  return escapeHtml(value).replace(/`/g, '&#96;')
}

function normalizeTagName(tagName: string | undefined): string {
  return String(tagName ?? '').trim().toLowerCase()
}

export function isHtmlTagBlocked(tagName: string | undefined, policy: HtmlPolicy = 'safe') {
  const normalized = normalizeTagName(tagName)
  if (!normalized)
    return false
  if (policy === 'escape')
    return true
  if (policy === 'trusted')
    return BLOCKED_HTML_TAGS.has(normalized)
  return !SAFE_ALLOWED_HTML_TAGS.has(normalized)
}

export function isHtmlTagHardBlocked(tagName: string | undefined, policy: HtmlPolicy = 'safe') {
  const normalized = normalizeTagName(tagName)
  if (!normalized)
    return false
  if (policy === 'escape')
    return true
  if (policy === 'trusted')
    return BLOCKED_HTML_TAGS.has(normalized)
  return SAFE_BLOCKED_HTML_TAGS.has(normalized)
}

function serializeAttrs(attrs: Record<string, string>): string {
  const pairs = Object.entries(attrs)
  if (pairs.length === 0)
    return ''

  return pairs
    .map(([name, value]) => value === '' ? ` ${name}` : ` ${name}="${escapeAttr(value)}"`)
    .join('')
}

function parseHtmlTokenTag(rawContent: string) {
  const isClosing = rawContent.startsWith('/')
  const source = isClosing ? rawContent.slice(1) : rawContent
  const match = source.match(HTML_TOKEN_TAG_NAME_RE)
  if (!match)
    return null

  return {
    attrsStr: isClosing ? '' : source.slice(match[0].length).trimStart(),
    isClosing,
    isSelfClosing: !isClosing && rawContent.trimEnd().endsWith('/'),
    tagName: match[1],
  }
}

function isUnsafeSrcset(value: string, tagName?: string) {
  const candidates = value
    .split(',')
    .map(candidate => candidate.trim())
    .filter(Boolean)

  if (candidates.length === 0)
    return false

  return candidates.some((candidate) => {
    const url = candidate.split(/\s+/, 1)[0] ?? ''
    return !url || isUnsafeHtmlUrl(url, { tagName, attrName: 'srcset' })
  })
}

let cachedDomElementMethods: Set<string> | null = null

function getDomElementMethods(): Set<string> | null {
  if (typeof HTMLElement === 'undefined')
    return null
  if (!cachedDomElementMethods) {
    const methods = new Set<string>()
    let cur: object | null = HTMLElement.prototype
    while (cur && cur !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(cur)) {
        const desc = Object.getOwnPropertyDescriptor(cur, name)
        if (desc && typeof desc.value === 'function')
          methods.add(name)
      }
      cur = Object.getPrototypeOf(cur)
    }
    cachedDomElementMethods = methods
  }
  return cachedDomElementMethods
}

function shouldDropHtmlAttr(lowerKey: string, value: string, policy: HtmlPolicy, tagName?: string, rawKey?: string) {
  if (DANGEROUS_HTML_ATTRS.has(lowerKey))
    return true
  const normalizedTag = normalizeTagName(tagName)
  const isStandardOrUntagged = !normalizedTag || EXTENDED_STANDARD_HTML_TAGS.has(normalizedTag)
  if (isStandardOrUntagged) {
    if (HYPERLINK_CLOBBERING_ATTRS.has(lowerKey))
      return true
    if (rawKey && getDomElementMethods()?.has(rawKey))
      return true
  }
  if (policy === 'safe' && lowerKey === 'style')
    return true
  if (lowerKey === 'srcset')
    return isUnsafeSrcset(value, tagName)
  if (URL_HTML_ATTRS.has(lowerKey) && value && isUnsafeHtmlUrl(value, { tagName, attrName: lowerKey }))
    return true
  return false
}

function resolveCaseInsensitiveAttrKey(
  attrs: Record<string, string>,
  lowerAttrName: string,
  keyByLower?: Map<string, string> | null,
) {
  if (keyByLower)
    return keyByLower.get(lowerAttrName)
  return Object.prototype.hasOwnProperty.call(attrs, lowerAttrName) ? lowerAttrName : undefined
}

function hardenAnchorAttrs(
  clean: Record<string, string>,
  policy: HtmlPolicy,
  tagName?: string,
  hadHref = false,
  keyByLower?: Map<string, string> | null,
) {
  if (policy !== 'safe' || normalizeTagName(tagName) !== 'a')
    return clean

  const hrefKey = resolveCaseInsensitiveAttrKey(clean, 'href', keyByLower)
  if (hadHref && (!hrefKey || !clean[hrefKey])) {
    const targetKey = resolveCaseInsensitiveAttrKey(clean, 'target', keyByLower)
    const relKey = resolveCaseInsensitiveAttrKey(clean, 'rel', keyByLower)
    if (targetKey)
      delete clean[targetKey]
    if (relKey)
      delete clean[relKey]
    return clean
  }

  const targetKey = resolveCaseInsensitiveAttrKey(clean, 'target', keyByLower)
  const target = targetKey ? String(clean[targetKey]).trim() : ''
  if (targetKey && targetKey !== 'target') {
    delete clean[targetKey]
    if (target)
      clean.target = target
  }
  if (target.toLowerCase() !== '_blank')
    return clean

  const relKey = resolveCaseInsensitiveAttrKey(clean, 'rel', keyByLower)
  const relTokens = new Set(
    String(relKey ? clean[relKey] : '')
      .split(/\s+/)
      .map(token => token.trim())
      .filter(Boolean)
      .filter(token => token.toLowerCase() !== 'opener'),
  )
  relTokens.add('noopener')
  relTokens.add('noreferrer')
  if (relKey && relKey !== 'rel')
    delete clean[relKey]
  clean.rel = Array.from(relTokens).join(' ')
  return clean
}

function sanitizeHtmlContentAttrs(attrs: Record<string, string>, policy: HtmlPolicy = 'safe', tagName?: string) {
  return sanitizeHtmlAttrs(attrs, policy, tagName)
}

export function isCustomHtmlComponentTag(
  tagName: string,
  customComponents: Record<string, unknown>,
) {
  const lowerTag = tagName.toLowerCase()
  if (EXTENDED_STANDARD_HTML_TAGS.has(lowerTag))
    return false
  return hasOwn(customComponents, lowerTag) || hasOwn(customComponents, tagName)
}

export function sanitizeHtmlAttrs(attrs: Record<string, string>, policy: HtmlPolicy = 'safe', tagName?: string) {
  const clean: Record<string, string> = {}
  if (!attrs || typeof attrs !== 'object')
    return clean

  let keyByLower: Map<string, string> | null = null
  let hadHref = false

  const isPairs = Array.isArray(attrs)
  const entries = isPairs
    ? (attrs as unknown as Array<[string, unknown]>)
    : Object.entries(attrs)

  for (const [rawKey, entryVal] of entries) {
    if (typeof rawKey !== 'string')
      continue
    const safeName = rawKey.trim()
    if (!safeName)
      continue
    const rawValue = isPairs && entryVal == null ? '' : entryVal
    if (rawValue == null || (rawValue as unknown) === false || typeof rawValue === 'object' || typeof rawValue === 'function' || typeof rawValue === 'symbol')
      continue
    const value = typeof rawValue === 'string' ? rawValue : (rawValue as unknown) === true ? '' : String(rawValue)
    const lowerKey = safeName.toLowerCase()
    if (lowerKey === 'href')
      hadHref = true
    if (!isSafeAttrName(safeName))
      continue
    if (shouldDropHtmlAttr(lowerKey, value, policy, tagName, safeName))
      continue
    if (keyByLower === null && safeName !== lowerKey) {
      keyByLower = new Map<string, string>()
      for (const existing of Object.keys(clean))
        keyByLower.set(existing, existing)
    }
    if (keyByLower !== null) {
      const existingKey = keyByLower.get(lowerKey)
      if (existingKey !== undefined && existingKey !== safeName)
        delete clean[existingKey]
      keyByLower.set(lowerKey, safeName)
    }
    clean[safeName] = value
  }
  return hardenAnchorAttrs(clean, policy, tagName, hadHref, keyByLower)
}

export function tokenAttrsToRecord(attrs?: Array<[string, string | null]> | null) {
  const record: Record<string, string> = {}
  if (!Array.isArray(attrs) || attrs.length === 0)
    return record

  for (const [key, value] of attrs) {
    if (!key)
      continue
    record[String(key)] = value == null ? '' : String(value)
  }

  return record
}

export function sanitizeHtmlTokenAttrs(
  attrs?: Array<[string, string | null]> | null,
  policy: HtmlPolicy = 'safe',
  tagName?: string,
) {
  const sanitized = sanitizeHtmlAttrs(tokenAttrsToRecord(attrs), policy, tagName)
  const pairs = Object.entries(sanitized).map(([key, value]) => [key, value] as [string, string])
  return pairs.length > 0 ? pairs : undefined
}

export function convertHtmlPropValue(value: string, key: string): HtmlPropValue {
  const lowerKey = key.toLowerCase()

  if (['checked', 'disabled', 'readonly', 'required', 'autofocus', 'multiple', 'hidden'].includes(lowerKey))
    return value === 'true' || value === '' || value === key

  if (['value', 'min', 'max', 'step', 'width', 'height', 'size', 'maxlength'].includes(lowerKey)) {
    const num = Number(value)
    if (value !== '' && !Number.isNaN(num))
      return num
  }

  return value
}

export function convertHtmlAttrsToProps(attrs: Record<string, string>) {
  const result: Record<string, HtmlPropValue> = {}
  for (const [key, value] of Object.entries(attrs))
    result[key] = convertHtmlPropValue(value, key)
  return result
}

function isMeaningfulText(text: string) {
  return text.trim().length > 0
}

function isAsciiHtmlWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function findHtmlCommentEnd(html: string, commentStart: number): number {
  const contentStart = commentStart + 4
  if (contentStart >= html.length)
    return -1
  if (html.charCodeAt(contentStart) === 62 /* > */)
    return contentStart + 1
  if (html.charCodeAt(contentStart) === 45 /* - */ && html.charCodeAt(contentStart + 1) === 62 /* > */)
    return contentStart + 2

  let searchPos = contentStart
  while (searchPos < html.length) {
    const dashIdx = html.indexOf('--', searchPos)
    if (dashIdx === -1)
      return -1
    const afterDash = html.charCodeAt(dashIdx + 2)
    if (afterDash === 62 /* > */)
      return dashIdx + 3
    if (afterDash === 33 /* ! */ && html.charCodeAt(dashIdx + 3) === 62 /* > */)
      return dashIdx + 4
    searchPos = dashIdx + 1
  }

  return -1
}

function parseHtmlTagAttrs(attrsStr: string): { attrs: Record<string, string>, isSelfClosing: boolean } {
  const attrs: Record<string, string> = {}
  const len = attrsStr.length
  let i = 0
  let hasTrailingSelfClosingSlash = false

  while (i < len) {
    while (i < len) {
      const code = attrsStr.charCodeAt(i)
      if (isAsciiHtmlWhitespace(code)) {
        i++
      }
      else if (code === 47 /* / */) {
        hasTrailingSelfClosingSlash = true
        i++
      }
      else {
        break
      }
    }
    if (i >= len)
      break

    hasTrailingSelfClosingSlash = false
    const nameStart = i
    if (attrsStr.charCodeAt(i) === 61 /* = */)
      i++
    while (i < len) {
      const code = attrsStr.charCodeAt(i)
      if (isAsciiHtmlWhitespace(code) || code === 47 /* / */ || code === 61 /* = */)
        break
      i++
    }
    const name = attrsStr.slice(nameStart, i)

    while (i < len && isAsciiHtmlWhitespace(attrsStr.charCodeAt(i)))
      i++

    let value = ''
    if (i < len && attrsStr.charCodeAt(i) === 61 /* = */) {
      i++
      while (i < len && isAsciiHtmlWhitespace(attrsStr.charCodeAt(i)))
        i++

      if (i < len) {
        const quote = attrsStr.charCodeAt(i)
        if (quote === 34 /* " */ || quote === 39 /* ' */) {
          i++
          const valStart = i
          const closeIdx = attrsStr.indexOf(quote === 34 ? '"' : '\'', i)
          if (closeIdx === -1) {
            value = attrsStr.slice(valStart)
            i = len
          }
          else {
            value = attrsStr.slice(valStart, closeIdx)
            i = closeIdx + 1
          }
        }
        else {
          const valStart = i
          while (i < len && !isAsciiHtmlWhitespace(attrsStr.charCodeAt(i)))
            i++
          value = attrsStr.slice(valStart, i)
        }
      }
    }

    attrs[name] = value
  }

  return {
    attrs,
    isSelfClosing: hasTrailingSelfClosingSlash,
  }
}

function findHtmlTagEnd(html: string, tagStart: number): number {
  const len = html.length
  let i = tagStart + 1
  let quote = 0
  let awaitingAttrValue = false
  let inUnquotedAttrValue = false

  while (i < len) {
    const code = html.charCodeAt(i)
    if (quote !== 0) {
      if (code === quote)
        quote = 0
      i++
      continue
    }
    if (code === 62 /* > */)
      return i
    if (inUnquotedAttrValue) {
      if (isAsciiHtmlWhitespace(code))
        inUnquotedAttrValue = false
      i++
      continue
    }
    if (awaitingAttrValue) {
      if (isAsciiHtmlWhitespace(code)) {
        i++
        continue
      }
      if (code === 34 /* " */ || code === 39 /* ' */) {
        quote = code
        awaitingAttrValue = false
        i++
        continue
      }
      awaitingAttrValue = false
      inUnquotedAttrValue = true
      i++
      continue
    }
    if (code === 61 /* = */)
      awaitingAttrValue = true
    i++
  }

  return -1
}

function tokenizeHtmlInternal(html: string, preserveWhitespaceText: boolean): HtmlToken[] {
  const tokens: HtmlToken[] = []
  let pos = 0

  const pushText = (text: string) => {
    if (preserveWhitespaceText || isMeaningfulText(text))
      tokens.push({ type: 'text', content: text })
  }

  while (pos < html.length) {
    const tagStart = html.indexOf('<', pos)
    if (tagStart === -1) {
      if (pos < html.length)
        pushText(html.slice(pos))
      break
    }

    if (tagStart > pos)
      pushText(html.slice(pos, tagStart))

    if (html.startsWith('<!--', tagStart)) {
      const commentEnd = findHtmlCommentEnd(html, tagStart)
      if (commentEnd !== -1) {
        pos = commentEnd
        continue
      }
      break
    }

    if (html.startsWith('![CDATA[', tagStart + 1)) {
      const cdataEnd = html.indexOf(']]>', tagStart)
      if (cdataEnd !== -1) {
        tokens.push({ type: 'text', content: html.slice(tagStart, cdataEnd + 3) })
        pos = cdataEnd + 3
        continue
      }
      break
    }

    if (html.startsWith('!', tagStart + 1)) {
      const specialEnd = html.indexOf('>', tagStart)
      if (specialEnd !== -1) {
        pos = specialEnd + 1
        continue
      }
      break
    }

    const tagEnd = findHtmlTagEnd(html, tagStart)
    if (tagEnd === -1)
      break

    const tagContent = html.slice(tagStart + 1, tagEnd)
    const parsedTag = parseHtmlTokenTag(tagContent)
    if (!parsedTag) {
      pushText(html.slice(tagStart, tagEnd + 1))
      pos = tagEnd + 1
      continue
    }

    if (parsedTag.isClosing) {
      tokens.push({ type: 'tag_close', tagName: parsedTag.tagName })
      pos = tagEnd + 1
      continue
    }

    const parsedAttrs = parsedTag.attrsStr
      ? parseHtmlTagAttrs(parsedTag.attrsStr)
      : { attrs: {}, isSelfClosing: parsedTag.isSelfClosing }

    tokens.push({
      type: parsedAttrs.isSelfClosing || VOID_HTML_TAGS.has(parsedTag.tagName.toLowerCase()) ? 'self_closing' : 'tag_open',
      tagName: parsedTag.tagName,
      attrs: parsedAttrs.attrs,
    })

    pos = tagEnd + 1
  }

  return tokens
}

export function tokenizeHtml(html: string): HtmlToken[] {
  return tokenizeHtmlInternal(html, false)
}

function tokenizeHtmlPreservingText(html: string): HtmlToken[] {
  return tokenizeHtmlInternal(html, true)
}

function serializeLiteralHtmlTag(token: HtmlToken) {
  const tagName = String(token.tagName ?? '').trim()
  if (!tagName)
    return ''

  if (token.type === 'tag_close')
    return `&lt;/${escapeHtml(tagName)}&gt;`

  const attrs = Object.entries(token.attrs ?? {})
    .map(([name, value]) => value === '' ? ` ${escapeHtml(name)}` : ` ${escapeHtml(name)}="${escapeAttr(value)}"`)
    .join('')

  return token.type === 'self_closing'
    ? `&lt;${escapeHtml(tagName)}${attrs} /&gt;`
    : `&lt;${escapeHtml(tagName)}${attrs}&gt;`
}

export function hasCustomHtmlComponents(
  content: string,
  customComponents: Record<string, unknown>,
) {
  if (!content || !content.includes('<'))
    return false
  if (!customComponents || Object.keys(customComponents).length === 0)
    return false
  for (const token of tokenizeHtml(content)) {
    if ((token.type === 'tag_open' || token.type === 'self_closing') && isCustomHtmlComponentTag(token.tagName ?? '', customComponents))
      return true
  }
  return false
}

export function sanitizeHtmlContent(content: string, policy: HtmlPolicy = 'safe'): string {
  if (!content)
    return ''

  if (policy === 'escape')
    return escapeHtml(content)

  const tokens = tokenizeHtmlPreservingText(content)
  const stack: string[] = []
  const output: string[] = []
  const blockedStack: string[] = []

  for (const token of tokens) {
    if (token.type === 'text') {
      if (blockedStack.length === 0)
        output.push(escapeHtml(token.content ?? ''))
      continue
    }

    const tagName = normalizeTagName(token.tagName)
    if (!tagName)
      continue

    if (isHtmlTagHardBlocked(tagName, policy)) {
      if (token.type === 'tag_open')
        blockedStack.push(tagName)
      else if (token.type === 'tag_close' && blockedStack[blockedStack.length - 1] === tagName)
        blockedStack.pop()
      continue
    }

    if (blockedStack.length > 0)
      continue

    if (policy === 'safe' && isHtmlTagBlocked(tagName, policy)) {
      output.push(serializeLiteralHtmlTag(token))
      continue
    }

    if (token.type === 'self_closing') {
      output.push(`<${tagName}${serializeAttrs(sanitizeHtmlContentAttrs(token.attrs ?? {}, policy, tagName))}>`)
      if (!VOID_HTML_TAGS.has(tagName))
        output.push(`</${tagName}>`)
      continue
    }

    if (token.type === 'tag_open') {
      output.push(`<${tagName}${serializeAttrs(sanitizeHtmlContentAttrs(token.attrs ?? {}, policy, tagName))}>`)
      if (!VOID_HTML_TAGS.has(tagName))
        stack.push(tagName)
      continue
    }

    const matchedIndex = stack.lastIndexOf(tagName)
    if (matchedIndex === -1)
      continue

    while (stack.length > matchedIndex + 1) {
      const danglingTag = stack.pop()
      if (danglingTag)
        output.push(`</${danglingTag}>`)
    }

    const closingTag = stack.pop()
    if (closingTag)
      output.push(`</${closingTag}>`)
  }

  while (stack.length > 0) {
    const danglingTag = stack.pop()
    if (danglingTag)
      output.push(`</${danglingTag}>`)
  }

  return output.join('')
}
