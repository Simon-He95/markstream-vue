import type { BaseNode } from 'stream-markdown-parser'
import { normalizeCustomHtmlTags, normalizeCustomHtmlTagName as normalizeTagName } from 'stream-markdown-parser'

interface CustomTagSegment {
  tag: string
  start: number
  end: number
  innerContent: string
  raw: string
  loading: boolean
}

interface CustomTagOpen {
  tag: string
  start: number
  openEnd: number
}

type HydratableNode = BaseNode & {
  tag?: string
  content?: string
  [key: string]: unknown
}

const TAG_NAME_START_RE = /^\/?([A-Z][\w:-]*)(?=[\s/>]|$)/i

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

function scanHtmlTagEnd(html: string, attrStart: number): { end: number, selfClosing: boolean } {
  const len = html.length
  let i = attrStart
  let quote = 0
  let awaitingAttrValue = false
  let inUnquotedAttrValue = false
  let selfClosing = false

  while (i < len) {
    const code = html.charCodeAt(i)
    if (quote !== 0) {
      if (code === quote)
        quote = 0
      i++
      continue
    }
    if (code === 62 /* > */)
      return { end: i, selfClosing }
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
        selfClosing = false
        i++
        continue
      }
      awaitingAttrValue = false
      inUnquotedAttrValue = true
      selfClosing = false
      i++
      continue
    }
    if (isAsciiHtmlWhitespace(code)) {
      i++
      continue
    }
    if (code === 47 /* / */) {
      selfClosing = true
      i++
      continue
    }
    selfClosing = false
    if (code === 61 /* = */)
      awaitingAttrValue = true
    i++
  }

  return { end: -1, selfClosing: false }
}

export function hydrateCustomTagContent<T extends BaseNode>(
  nodes: readonly T[] | null | undefined,
  source: string,
  customHtmlTags?: readonly string[],
): T[] {
  const normalizedTags = normalizeCustomHtmlTags(customHtmlTags)
  const tagSet = new Set(normalizedTags)
  if (!source || tagSet.size === 0 || !Array.isArray(nodes) || nodes.length === 0)
    return Array.isArray(nodes) ? nodes.slice() : []

  const segments = collectCustomTagSegments(source, tagSet)
  if (segments.length === 0)
    return nodes.slice()

  let segmentIndex = 0
  const cloned = nodes.map(node => cloneNodeTree(node))

  const visitNode = (node: HydratableNode) => {
    if (!node || typeof node !== 'object')
      return

    const tag = resolveCustomTagName(node, tagSet)
    if (tag) {
      const segment = consumeNextSegment(segments, tag, () => segmentIndex, nextIndex => (segmentIndex = nextIndex))
      if (segment) {
        node.tag = tag
        node.type = tag
        node.content = segment.innerContent
        node.raw = segment.raw
        if (typeof node.loading !== 'boolean')
          node.loading = segment.loading
      }
    }

    for (const value of Object.values(node)) {
      if (!Array.isArray(value))
        continue
      for (const child of value) {
        if (child && typeof child === 'object')
          visitNode(child as HydratableNode)
      }
    }
  }

  for (const node of cloned)
    visitNode(node)

  return cloned
}

function maskCodeAndCommentSpans(source: string): string {
  const chars = source.split('')
  const len = chars.length
  let i = 0
  let lineStart = true
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  while (i < len) {
    const ch = chars[i]!

    if (inFence) {
      if (lineStart) {
        let p = i
        while (p < len) {
          let spaces = 0
          while (p < len && chars[p] === ' ' && spaces < 3) {
            p++
            spaces++
          }
          if (chars[p] === '>') {
            p++
            if (chars[p] === ' ' || chars[p] === '\t')
              p++
            continue
          }
          break
        }
        let run = 0
        while (p + run < len && chars[p + run] === fenceChar)
          run++
        if (run >= fenceLen) {
          let q = p + run
          while (q < len && (chars[q] === ' ' || chars[q] === '\t'))
            q++
          if (q >= len || chars[q] === '\n' || chars[q] === '\r') {
            for (let k = i; k < q; k++) {
              if (chars[k] !== '\n' && chars[k] !== '\r')
                chars[k] = ' '
            }
            inFence = false
            i = q
            lineStart = false
            continue
          }
        }
      }
      if (ch === '\n' || ch === '\r') {
        lineStart = true
      }
      else {
        chars[i] = ' '
        lineStart = false
      }
      i++
      continue
    }

    if (lineStart) {
      let p = i
      while (p < len) {
        let spaces = 0
        while (p < len && chars[p] === ' ' && spaces < 3) {
          p++
          spaces++
        }
        if (chars[p] === '>') {
          p++
          if (chars[p] === ' ' || chars[p] === '\t')
            p++
          continue
        }
        break
      }
      const fc = chars[p]
      if (fc === '`' || fc === '~') {
        let run = 0
        while (p + run < len && chars[p + run] === fc)
          run++
        if (run >= 3) {
          let infoEnd = p + run
          let validFence = true
          while (infoEnd < len && chars[infoEnd] !== '\n' && chars[infoEnd] !== '\r') {
            if (fc === '`' && chars[infoEnd] === '`')
              validFence = false
            infoEnd++
          }
          if (validFence) {
            for (let k = i; k < infoEnd; k++)
              chars[k] = ' '
            inFence = true
            fenceChar = fc
            fenceLen = run
            i = infoEnd
            lineStart = false
            continue
          }
        }
      }
    }

    if (ch === '\n' || ch === '\r') {
      lineStart = true
      i++
      continue
    }
    lineStart = false

    if (ch === '<' && source.startsWith('<!--', i)) {
      const closeEnd = findHtmlCommentEnd(source, i)
      const end = closeEnd === -1 ? len : closeEnd
      for (let k = i; k < end; k++) {
        if (chars[k] !== '\n' && chars[k] !== '\r')
          chars[k] = ' '
      }
      i = end
      continue
    }

    if (ch === '`') {
      let tickLen = 0
      while (i + tickLen < len && chars[i + tickLen] === '`')
        tickLen++
      let search = i + tickLen
      let closeStart = -1
      while (search < len) {
        if (chars[search] === '\n' || chars[search] === '\r') {
          let nextLine = search + (chars[search] === '\r' && chars[search + 1] === '\n' ? 2 : 1)
          while (nextLine < len && (chars[nextLine] === ' ' || chars[nextLine] === '\t'))
            nextLine++
          if (nextLine < len && (chars[nextLine] === '\n' || chars[nextLine] === '\r'))
            break
        }
        if (chars[search] === '`') {
          let run = 0
          while (search + run < len && chars[search + run] === '`')
            run++
          if (run === tickLen) {
            closeStart = search
            break
          }
          search += run
          continue
        }
        search++
      }
      if (closeStart !== -1) {
        const end = closeStart + tickLen
        for (let k = i; k < end; k++) {
          if (chars[k] !== '\n' && chars[k] !== '\r')
            chars[k] = ' '
        }
        i = end
        continue
      }
      i += tickLen
      continue
    }

    i++
  }

  return chars.join('')
}

function collectCustomTagSegments(source: string, tagSet: Set<string>) {
  const masked = maskCodeAndCommentSpans(source)
  const stack: CustomTagOpen[] = []
  const segments: CustomTagSegment[] = []
  let pos = 0

  while (pos < masked.length) {
    const lt = masked.indexOf('<', pos)
    if (lt === -1)
      break
    const headMatch = masked.slice(lt + 1).match(TAG_NAME_START_RE)
    if (!headMatch) {
      pos = lt + 1
      continue
    }
    const isClosing = masked.charCodeAt(lt + 1) === 47 /* / */
    const attrStart = lt + 1 + headMatch[0].length
    const scanned = scanHtmlTagEnd(masked, attrStart)
    if (scanned.end === -1)
      break

    const tokenEnd = scanned.end + 1
    pos = tokenEnd
    const tag = normalizeTagName(headMatch[1])
    if (!tag || !tagSet.has(tag))
      continue

    if (!isClosing) {
      if (scanned.selfClosing) {
        segments.push({
          tag,
          start: lt,
          end: tokenEnd,
          innerContent: '',
          raw: source.slice(lt, tokenEnd),
          loading: false,
        })
        continue
      }
      stack.push({
        tag,
        start: lt,
        openEnd: tokenEnd,
      })
      continue
    }

    const openIndex = findLastOpenIndex(stack, tag)
    if (openIndex < 0)
      continue

    const [open] = stack.splice(openIndex, 1)
    segments.push({
      tag,
      start: open.start,
      end: tokenEnd,
      innerContent: source.slice(open.openEnd, lt),
      raw: source.slice(open.start, tokenEnd),
      loading: false,
    })
  }

  for (const open of stack) {
    segments.push({
      tag: open.tag,
      start: open.start,
      end: source.length,
      innerContent: source.slice(open.openEnd),
      raw: source.slice(open.start),
      loading: true,
    })
  }

  return segments.sort((left, right) => {
    if (left.start !== right.start)
      return left.start - right.start
    return right.end - left.end
  })
}

function findLastOpenIndex(stack: CustomTagOpen[], tag: string) {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    if (stack[index]?.tag === tag)
      return index
  }
  return -1
}

function consumeNextSegment(
  segments: CustomTagSegment[],
  tag: string,
  getIndex: () => number,
  setIndex: (value: number) => void,
) {
  let index = getIndex()
  while (index < segments.length) {
    const segment = segments[index]
    index += 1
    if (segment.tag !== tag)
      continue
    setIndex(index)
    return segment
  }
  setIndex(index)
  return null
}

function resolveCustomTagName(node: Record<string, unknown>, tagSet: Set<string>) {
  const byTag = normalizeTagName(node.tag)
  if (byTag && tagSet.has(byTag))
    return byTag

  const byType = normalizeTagName(node.type)
  return byType && tagSet.has(byType) ? byType : ''
}

function cloneNodeTree<T extends BaseNode>(node: T): T {
  if (!node || typeof node !== 'object')
    return node

  const cloned = Array.isArray(node)
    ? node.map(item => cloneNodeTree(item)) as unknown as T
    : { ...node }

  if (!Array.isArray(cloned)) {
    for (const [key, value] of Object.entries(cloned as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        (cloned as Record<string, unknown>)[key] = value.map(item => cloneNodeTree(item as BaseNode))
      }
    }
  }

  return cloned
}
