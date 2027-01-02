import type { MarkdownIt } from '../markdown-it-types'
import type { MarkdownToken } from '../types'
import { normalizeCustomHtmlTagName } from '../customHtmlTags'
import { STANDARD_BLOCK_HTML_TAGS, STANDARD_HTML_TAGS, VOID_HTML_TAGS } from '../htmlTags'
import { escapeTagForRegExp, findTagCloseIndexOutsideQuotes } from '../htmlTagUtils'
import { findNextHtmlBlockFromSource } from '../parser/html/source-scanner'

const VOID_TAGS = VOID_HTML_TAGS

// A conservative set of common HTML tags used to detect streaming mid-states.
// We only suppress/merge partial tags for these names to avoid false positives
// (e.g., autolinks like <http://...>).
const BASE_COMMON_HTML_TAGS = STANDARD_HTML_TAGS

const BLOCK_LEVEL_HTML_TAGS = new Set<string>(STANDARD_BLOCK_HTML_TAGS)
BLOCK_LEVEL_HTML_TAGS.delete('details')

const TAG_NAME_AT_START_RE = /^<\s*(?:\/\s*)?([A-Z][\w-]*)/i
const STRICT_OPEN_TAG_NAME_AT_START_RE = /^<\s*([A-Z][\w:-]*)(?=[\s/>]|$)/i

function getHtmlInlineTagName(content: string) {
  return (content.match(TAG_NAME_AT_START_RE)?.[1] ?? '').toLowerCase()
}

function isHtmlInlineClosingTag(content: string) {
  return /^\s*<\s*\//.test(content)
}

function isSelfClosingHtmlInline(content: string, tag: string) {
  return VOID_TAGS.has(tag) || /\/\s*>\s*$/.test(content)
}

function findMatchingCloseChildIndex(
  children: Array<{ type?: string, content?: string }>,
  tag: string,
) {
  let depth = 0

  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (!child || child.type !== 'html_inline')
      continue

    const content = String(child.content ?? '')
    const childTag = getHtmlInlineTagName(content)
    if (childTag !== tag)
      continue

    if (isHtmlInlineClosingTag(content)) {
      if (depth === 0)
        return index
      depth--
      continue
    }

    if (!isSelfClosingHtmlInline(content, childTag))
      depth++
  }

  return -1
}

function getTrailingOpenDepth(
  children: Array<{ type?: string, content?: string }>,
  tag: string,
) {
  let depth = 0

  for (const child of children) {
    if (!child || child.type !== 'html_inline')
      continue

    const content = String(child.content ?? '')
    const childTag = getHtmlInlineTagName(content)
    if (childTag !== tag)
      continue

    if (isHtmlInlineClosingTag(content)) {
      if (depth > 0)
        depth--
      continue
    }

    if (!isSelfClosingHtmlInline(content, childTag))
      depth++
  }

  return depth
}

function findMatchingCloseRangeInHtml(content: string, tag: string, startIndex = 0) {
  const tokenRe = new RegExp(String.raw`<\s*(\/?)\s*${escapeTagForRegExp(tag)}(?=[\s>/])[^>]*>`, 'gi')
  tokenRe.lastIndex = Math.max(0, startIndex)
  let depth = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(content)) !== null) {
    const raw = match[0] ?? ''
    const closing = !!match[1]
    const selfClosing = !closing && /\/\s*>$/.test(raw)

    if (closing) {
      if (depth === 0) {
        return {
          start: match.index,
          end: match.index + raw.length,
        }
      }
      depth--
      continue
    }

    if (!selfClosing)
      depth++
  }

  return null
}

function getTrailingCustomTagDepthInHtml(content: string, tag: string) {
  const tokenRe = new RegExp(String.raw`<\s*(\/?)\s*${escapeTagForRegExp(tag)}(?=[\s>/])[^>]*>`, 'gi')
  let depth = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(content)) !== null) {
    const raw = match[0] ?? ''
    const closing = !!match[1]
    const selfClosing = !closing && /\/\s*>$/.test(raw)

    if (closing) {
      if (depth > 0)
        depth--
      continue
    }

    if (!selfClosing)
      depth++
  }

  return depth
}

function tokenToRaw(token: MarkdownToken) {
  const shape = token as unknown as { raw?: string, markup?: string, content?: string }
  return String(shape.raw ?? shape.content ?? shape.markup ?? '')
}

function getMutableMeta(token: MarkdownToken) {
  const target = token as MarkdownToken & { meta?: Record<string, unknown> | null }
  if (!target.meta)
    target.meta = {}
  return target.meta as Record<string, unknown>
}

function setCustomHtmlSourceMeta(token: MarkdownToken, raw: string, inner: string) {
  const meta = getMutableMeta(token)
  meta.markstreamCustomHtmlRaw = raw
  meta.markstreamCustomHtmlInner = inner
}

function attachCustomHtmlSourceMeta(tokens: MarkdownToken[], customTagSet: Set<string>) {
  if (!customTagSet.size)
    return

  const customTagOpenRes = Array.from(customTagSet, tag => new RegExp(String.raw`<\s*${escapeTagForRegExp(tag)}(?=[\s>/])`, 'i'))
  const stack: Array<{ tag: string, token: MarkdownToken, raw: string, inner: string }> = []
  let needsTopLevelSeparator = false

  const mayOpenCustomTag = (source: string) => {
    if (!source)
      return false
    return customTagOpenRes.some(re => re.test(source))
  }

  const appendToOpenFrames = (raw: string) => {
    if (!raw || !stack.length)
      return
    for (const frame of stack) {
      frame.raw += raw
      frame.inner += raw
    }
  }

  const appendTopLevelSeparator = () => {
    if (!stack.length || !needsTopLevelSeparator)
      return
    appendToOpenFrames('\n')
    needsTopLevelSeparator = false
  }

  const appendSourceGap = (gap: string) => {
    appendToOpenFrames(gap)
  }

  const closeTopFrameWithRaw = (raw: string) => {
    for (let i = 0; i < stack.length; i++) {
      stack[i].raw += raw
      if (i < stack.length - 1)
        stack[i].inner += raw
    }

    const frame = stack.pop()!
    setCustomHtmlSourceMeta(frame.token, frame.raw, frame.inner)
  }

  const getTopFrameClosePrefix = (raw: string) => {
    const tag = stack[stack.length - 1]?.tag
    if (!tag)
      return null
    const closePrefixRe = new RegExp(String.raw`^\s*<\s*\/\s*${escapeTagForRegExp(tag)}\s*>`, 'i')
    return raw.match(closePrefixRe)?.[0] ?? null
  }

  const startsWithTopFrameClose = (source: string) => {
    return !!getTopFrameClosePrefix(source)
  }

  const handleToken = (child: MarkdownToken, raw: string, knownTag?: string) => {
    const tag = knownTag ?? (child.type === 'html_inline'
      ? getHtmlInlineTagName(raw)
      : '')
    const isCustomTag = tag && customTagSet.has(tag)

    if (!isCustomTag) {
      appendToOpenFrames(raw)
      return
    }

    const closing = isHtmlInlineClosingTag(raw)
    const selfClosing = !closing && isSelfClosingHtmlInline(raw, tag)

    if (closing) {
      if (!stack.length || stack[stack.length - 1].tag !== tag) {
        appendToOpenFrames(raw)
        return
      }

      closeTopFrameWithRaw(raw)
      return
    }

    appendToOpenFrames(raw)
    if (selfClosing) {
      setCustomHtmlSourceMeta(child, raw, '')
      return
    }

    stack.push({ tag, token: child, raw, inner: '' })
  }

  for (const token of tokens) {
    if (token.type === 'inline' && Array.isArray(token.children)) {
      const source = String(token.content ?? '')
      if (startsWithTopFrameClose(source))
        needsTopLevelSeparator = false
      else
        appendTopLevelSeparator()

      if (!stack.length && !mayOpenCustomTag(source)) {
        needsTopLevelSeparator = false
        continue
      }

      let cursor = 0
      let sourceReliable = true
      for (const child of token.children) {
        const childRaw = tokenToRaw(child)
        const tag = child.type === 'html_inline'
          ? getHtmlInlineTagName(childRaw)
          : ''
        const isCustomTag = tag && customTagSet.has(tag)
        let raw = childRaw

        if (sourceReliable && source && childRaw && (stack.length || isCustomTag)) {
          const index = source.indexOf(childRaw, cursor)
          if (index !== -1) {
            appendSourceGap(source.slice(cursor, index))
            raw = source.slice(index, index + childRaw.length)
            cursor = index + childRaw.length
          }
          else {
            if (stack.length && !isCustomTag)
              continue
            sourceReliable = false
          }
        }

        handleToken(child, raw, tag)
      }

      if (sourceReliable && source && cursor < source.length && stack.length)
        appendSourceGap(source.slice(cursor))

      needsTopLevelSeparator = stack.length > 0
      continue
    }

    if (stack.length && typeof token.content === 'string') {
      const raw = tokenToRaw(token)
      const closePrefix = token.type === 'html_block' ? getTopFrameClosePrefix(raw) : null
      if (closePrefix) {
        closeTopFrameWithRaw(`${needsTopLevelSeparator ? '\n' : ''}${closePrefix}`)
        needsTopLevelSeparator = stack.length > 0
        continue
      }
      if (!token.content)
        continue

      appendTopLevelSeparator()
      appendToOpenFrames(token.content)
      needsTopLevelSeparator = true
    }
  }

  for (const frame of stack)
    setCustomHtmlSourceMeta(frame.token, frame.raw, frame.inner)
}

/**
 * Gives a token and what is split off it lines of their own. `before` is the content in front of
 * the rest. The rest has no lines if the token has more content than lines, as when others were
 * merged into it.
 */
function splitTokenLines(token: MarkdownToken, before: string): [number, number] | undefined {
  const map = token.map
  if (!map)
    return undefined
  const restLine = map[0] + before.split('\n').length - 1
  if (restLine >= map[1])
    return undefined
  token.map = [map[0], map[0] + before.trimEnd().split('\n').length]
  return [restLine, map[1]]
}

function isNonElementHtmlBlock(content: string) {
  return /^\s*<\s*[!?]/.test(content)
}

function buildCommonHtmlTagSet(extraTags?: readonly string[]) {
  const set = new Set(BASE_COMMON_HTML_TAGS)
  if (extraTags && Array.isArray(extraTags)) {
    for (const t of extraTags) {
      const raw = String(t ?? '').trim()
      if (!raw)
        continue
      const m = raw.match(/^[<\s/]*([A-Z][\w-]*)/i)
      if (!m)
        continue
      set.add(m[1].toLowerCase())
    }
  }
  return set
}

// Sticky so the tag name is read in place: slicing the remaining source here
// allocates the whole tail for every scanned `<`.
const HTML_TAG_NAME_RE = /([A-Z][\w-]*)/iy
const HTML_WHITESPACE_RE = /[\t\n\f\r ]/
const HTML_ATTRIBUTE_NAME_START_RE = /[A-Z_:]/i

interface ScannedHtmlTag {
  index: number
  tag: string
  closing: boolean
  closeIndex: number
}

function isKnownHtmlTagPrefix(tag: string, tagSet: Set<string>) {
  for (const common of tagSet) {
    if (common.startsWith(tag))
      return true
  }
  return false
}

function skipHtmlWhitespace(content: string, index: number) {
  let cursor = index
  while (cursor < content.length && HTML_WHITESPACE_RE.test(content[cursor] ?? ''))
    cursor++
  return cursor
}

/**
 * A `<` starts an HTML tag only when a known tag name is followed by `>`,
 * `/`, or whitespace plus an attribute name. `a<b && c>d` and `a </ b` stay
 * comparisons: `&` is not an attribute, and the name is not glued to `<`.
 *
 * A `/` only closes a tag when it is immediately followed by `>` (or ends the
 * buffer while streaming), so comparisons such as `a<b/c>d` stay text.
 */
function scanHtmlTag(content: string, start: number, tagSet: Set<string>): ScannedHtmlTag | null {
  if (content[start] !== '<')
    return null

  let cursor = start + 1
  let closing = false
  if (content[cursor] === '/') {
    closing = true
    cursor++
    if (content[cursor] !== undefined && HTML_WHITESPACE_RE.test(content[cursor]))
      return null
  }

  HTML_TAG_NAME_RE.lastIndex = cursor
  const nameMatch = HTML_TAG_NAME_RE.exec(content)
  const rawName = nameMatch?.[1] ?? ''
  const tag = rawName.toLowerCase()
  if (!tag)
    return null

  const afterName = cursor + rawName.length
  const next = content[afterName]
  const nameIsKnown = tagSet.has(tag)
  if (!nameIsKnown) {
    // Keep a typed prefix such as "<fo" hidden until it becomes "<font".
    if (next !== undefined || !isKnownHtmlTagPrefix(tag, tagSet))
      return null
    return { index: start, tag, closing, closeIndex: -1 }
  }

  if (next === undefined)
    return { index: start, tag, closing, closeIndex: -1 }

  if (next !== '>' && next !== '/' && !HTML_WHITESPACE_RE.test(next))
    return null

  if (next === '/') {
    const afterSlash = content[afterName + 1]
    if (afterSlash === undefined)
      return { index: start, tag, closing, closeIndex: -1 }
    if (afterSlash !== '>')
      return null
  }

  if (HTML_WHITESPACE_RE.test(next)) {
    const attrAt = skipHtmlWhitespace(content, afterName)
    const attrChar = content[attrAt]
    if (attrChar === undefined)
      return { index: start, tag, closing, closeIndex: -1 }
    if (attrChar === '/') {
      const afterSlash = content[attrAt + 1]
      if (afterSlash === undefined)
        return { index: start, tag, closing, closeIndex: -1 }
      if (afterSlash !== '>')
        return null
    }
    else if (attrChar !== '>' && !HTML_ATTRIBUTE_NAME_START_RE.test(attrChar)) {
      return null
    }
  }

  return {
    index: start,
    tag,
    closing,
    closeIndex: findTagCloseIndexOutsideQuotes(content, start),
  }
}

function findFirstIncompleteTag(content: string, tagSet: Set<string>, next?: MarkdownToken) {
  let first:
    | { index: number, tag: string, closing: boolean }
    | null = null

  for (let index = 0; index < content.length; index++) {
    if (content[index] !== '<')
      continue
    const candidate = scanHtmlTag(content, index, tagSet)
    if (!candidate || candidate.closeIndex !== -1)
      continue
    first = { index: candidate.index, tag: candidate.tag, closing: candidate.closing }
    break
  }

  // Before another inline token a bare "<" is a comparison (`a < **b**`), except
  // before the URL of an autolink that is still being typed. The `label_close` of
  // a task list item is the end of its text.
  if (next && next.type !== 'label_close' && !(next.markup === 'linkify' && content.endsWith('<')))
    return first

  // Also swallow bare "<" or "</" at the end while typing.
  const bareClose = /<\/\s*$/.exec(content)
  if (bareClose && typeof bareClose.index === 'number') {
    const idx = bareClose.index
    const rest = content.slice(idx)
    if (!rest.includes('>') && (!first || idx < first.index))
      first = { index: idx, tag: '', closing: true }
  }

  const bareOpen = /<\s*$/.exec(content)
  if (bareOpen && typeof bareOpen.index === 'number') {
    const idx = bareOpen.index
    const rest = content.slice(idx)
    // Avoid matching "</" which is handled above.
    if (!rest.startsWith('</') && !rest.includes('>') && (!first || idx < first.index))
      first = { index: idx, tag: '', closing: false }
  }

  return first
}

/**
 * Tag set used to reconstruct inline HTML, mirroring the rule context so code
 * outside this plugin agrees on which tags become `html_inline`.
 */
export function createInlineHtmlTagSet(
  customHtmlTags?: readonly string[],
  envTags?: readonly unknown[],
): Set<string> {
  const names: string[] = []
  for (const raw of customHtmlTags ?? []) {
    const name = normalizeCustomHtmlTagName(String(raw ?? ''))
    if (name)
      names.push(name)
  }
  for (const raw of envTags ?? []) {
    const name = normalizeCustomHtmlTagName(String(raw ?? ''))
    if (name)
      names.push(name)
  }
  return buildCommonHtmlTagSet(names)
}

/**
 * Whether `pos` sits inside the source of a start tag this plugin will turn
 * into `html_inline` (for example the `href` value of `<a href="…">`).
 *
 * `tagStarts` are candidate `<` offsets before `pos`, nearest last; entries
 * that can never cover `pos` are dropped, and `closeIndexes` memoises the scan
 * of the remaining ones so each candidate is scanned at most once.
 *
 * The check runs on the raw inline source, so a start tag that a softbreak or
 * inline markup splits may still be guarded although token-level reconstruction
 * cannot rebuild it; the URL then stays literal text, matching `linkify: false`.
 */
export function isInsideReconstructedInlineHtmlTag(
  source: string,
  pos: number,
  tagStarts: number[],
  tagSet: Set<string>,
  closeIndexes: Map<number, number | null>,
): boolean {
  while (tagStarts.length) {
    const start = tagStarts[tagStarts.length - 1]!
    if (start >= pos) {
      // Callers only record `<` offsets before `pos`.
      break
    }

    let closeIndex = closeIndexes.get(start)
    if (closeIndex === undefined) {
      const scanned = scanHtmlTag(source, start, tagSet)
      closeIndex = !scanned || scanned.closing ? null : scanned.closeIndex
      closeIndexes.set(start, closeIndex)
    }

    if (closeIndex !== null && closeIndex >= pos)
      return true

    // `null` is not a reconstructed start tag, `-1` has no `>` at or after its
    // `<`, and a smaller index ended before `pos`: none of them can span `pos`
    // or any later position, so drop the candidate instead of rescanning it.
    tagStarts.pop()
    closeIndexes.delete(start)
  }

  return false
}

function splitTextToken(token: MarkdownToken, content: string) {
  const t = token as MarkdownToken & { content?: string, raw?: string }
  // Preserve the original MarkdownToken prototype (markdown-it-ts attaches helper methods).
  const nt = Object.assign(
    Object.create(Object.getPrototypeOf(t)),
    t,
    { type: 'text', content, raw: content },
  ) as MarkdownToken
  return nt
}

function fixStreamingHtmlInlineChildren(
  children: MarkdownToken[],
  tagSet: Set<string>,
  allowIncompleteTags = true,
) {
  if (!children.length)
    return { children }

  let hasHtmlCandidate = false
  for (let idx = 0; idx < children.length; idx++) {
    const child = children[idx]
    if (!child)
      continue
    if (child.type === 'html_inline' || child.type === 'html_block') {
      hasHtmlCandidate = true
      break
    }
    if (child.type === 'text' && typeof child.content === 'string' && child.content.includes('<')) {
      hasHtmlCandidate = true
      break
    }
  }
  if (!hasHtmlCandidate)
    return { children }

  const out: MarkdownToken[] = []
  let pending: {
    tag: string
    buffer: string
    closing: boolean
    tokens: MarkdownToken[]
    fromText: boolean
  } | null = null
  let pendingAtEnd: string | null = null
  let nextChild: MarkdownToken | undefined

  function createTextToken(text: string, baseToken?: MarkdownToken) {
    if (baseToken)
      return splitTextToken(baseToken, text)
    return { type: 'text', content: text, raw: text } as MarkdownToken
  }

  function pushTextPart(text: string, baseToken?: MarkdownToken) {
    if (!text)
      return
    out.push(createTextToken(text, baseToken))
  }

  function flushPendingAsText() {
    if (!pending)
      return
    const tokens = pending.tokens
    pending = null
    pendingAtEnd = null

    const last = tokens[tokens.length - 1]
    if (tokens.length > 1)
      out.push(...tokens.slice(0, -1))

    if (last?.type === 'text') {
      const content = String(last.content ?? '')
      if (content)
        processTextChunk(content, last)
    }
    else if (last) {
      out.push(last)
    }
  }

  function splitCompleteHtmlFromText(chunk: string, baseToken?: MarkdownToken) {
    let cursor = 0
    // Accumulate literal text so a rejected "<" does not split the run into
    // multiple text tokens (markdown-it-ts' text_join keeps the last token's
    // `raw`, which corrupts html fragments built from `raw`).
    let textStart = 0
    while (cursor < chunk.length) {
      const lt = chunk.indexOf('<', cursor)
      if (lt === -1)
        break

      const scanned = scanHtmlTag(chunk, lt, tagSet)
      if (!scanned || scanned.closeIndex === -1) {
        cursor = lt + 1
        continue
      }

      const tagText = chunk.slice(lt, scanned.closeIndex + 1)
      if (tagSet.has(scanned.tag)) {
        pushTextPart(chunk.slice(textStart, lt), baseToken)
        out.push({
          type: 'html_inline',
          tag: '',
          content: tagText,
          raw: tagText,
        } as MarkdownToken)
        cursor = lt + tagText.length
        textStart = cursor
        continue
      }

      cursor = lt + tagText.length
    }

    if (textStart < chunk.length)
      pushTextPart(chunk.slice(textStart), baseToken)
  }

  function processTextChunk(chunk: string, baseToken?: MarkdownToken) {
    if (!chunk)
      return
    const match = allowIncompleteTags ? findFirstIncompleteTag(chunk, tagSet, nextChild) : null
    if (!match) {
      splitCompleteHtmlFromText(chunk, baseToken)
      return
    }

    const before = chunk.slice(0, match.index)
    if (before)
      splitCompleteHtmlFromText(before, baseToken)
    pending = {
      tag: match.tag,
      buffer: chunk.slice(match.index),
      closing: match.closing,
      tokens: [createTextToken(chunk.slice(match.index), baseToken)],
      fromText: true,
    }
    pendingAtEnd = pending.buffer
  }

  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    nextChild = children[index + 1]
    if (pending) {
      pending.buffer += tokenToRaw(child)
      pending.tokens.push(child)
      pendingAtEnd = pending.buffer
      const closeIdx = findTagCloseIndexOutsideQuotes(pending.buffer)
      if (closeIdx === -1) {
        // still incomplete: swallow this token to avoid rendering jitter
        continue
      }

      // The raw buffer drops markdown markup (`a<b **x** && c>d` becomes
      // `a<b x && c>d`), so a candidate that crossed an inline token is not a
      // real tag even when the reconstructed text happens to look valid.
      const candidate = scanHtmlTag(pending.buffer, 0, tagSet)
      const crossedInlineMarkup = pending.fromText && pending.tokens.some(token => token.type !== 'text')
      if (!candidate || candidate.closeIndex === -1 || crossedInlineMarkup) {
        flushPendingAsText()
        continue
      }

      const tagChunk = pending.buffer.slice(0, closeIdx + 1)
      const afterChunk = pending.buffer.slice(closeIdx + 1)
      out.push({
        type: 'html_inline',
        tag: '',
        content: tagChunk,
        raw: tagChunk,
      } as MarkdownToken)
      pending = null
      pendingAtEnd = null
      if (afterChunk)
        processTextChunk(afterChunk)
      continue
    }

    if (child.type === 'html_inline') {
      const content = tokenToRaw(child)
      const tagMatch = content.match(TAG_NAME_AT_START_RE)
      const tagName = (tagMatch?.[1] ?? '').toLowerCase()
      if (allowIncompleteTags && tagName && tagSet.has(tagName) && findTagCloseIndexOutsideQuotes(content) === -1) {
        // markdown-it may prematurely close a tag at a ">" inside a quoted
        // attribute value (e.g. `<a href="...a>b`), producing a broken html_inline
        // token. Treat it as a streaming mid-state and swallow until we see a
        // real tag close ">" outside quotes.
        pending = {
          tag: tagName,
          buffer: content,
          closing: /^<\s*\//.test(content),
          tokens: [child],
          fromText: false,
        }
        pendingAtEnd = pending.buffer
        continue
      }
    }

    if (child.type === 'text') {
      const content = String((child as MarkdownToken).content ?? '')
      if (!content.includes('<')) {
        out.push(child)
        continue
      }
      processTextChunk(content, child)
      continue
    }

    out.push(child)
  }

  return {
    children: out,
    pendingBuffer: pendingAtEnd ?? undefined,
  }
}

export interface FixHtmlInlineOptions {
  /**
   * Custom HTML-like tag names that should participate in streaming
   * mid-state suppression and complete-tag splitting (e.g. ['thinking']).
   */
  customHtmlTags?: readonly string[]
}

const BASE_AUTO_CLOSE_INLINE_TAGS = [
  'a',
  'span',
  'strong',
  'em',
  'b',
  'i',
  'u',
]

export function applyFixHtmlInlineTokens(md: MarkdownIt, options: FixHtmlInlineOptions = {}) {
  // A standalone self-closing details ends on this line. Let the block
  // parser handle the following Markdown with its own source map rather
  // than repeatedly splitting and rescanning an entire HTML suffix.
  md.block.ruler.before('html_block', 'self_closed_details', (state: {
    src: string
    bMarks: number[]
    eMarks: number[]
    tShift: number[]
    sCount: number[]
    blkIndent: number
    line: number
    push: (type: string, tag: string, nesting: number) => MarkdownToken
    getLines: (start: number, end: number, indent: number, keepLastLF: boolean) => string
  }, line: number, end: number, silent: boolean) => {
    const start = state.bMarks[line] + state.tShift[line]
    if (state.src.charCodeAt(start) !== 60 || !md.options.html || state.sCount[line] - state.blkIndent >= 4)
      return false
    const lineText = (i: number) => state.src.slice(state.bMarks[i] + state.tShift[i], state.eMarks[i]).trimEnd()
    const isSelfClosed = (raw: string) => /^<details(?=[\s/])/i.test(raw) && /\/\s*>$/.test(raw) && findTagCloseIndexOutsideQuotes(raw) === raw.length - 1
    let raw = lineText(line)
    if (!/^<\/?details(?=[\s/>]|$)/i.test(raw))
      return false
    let next = line + 1
    // Attribute values may span lines and contain quoted '>'. Stop at
    // the first real tag end, never at a following sibling's '/>'.
    if (/^<details/i.test(raw) && findTagCloseIndexOutsideQuotes(raw) === -1) {
      const close = findTagCloseIndexOutsideQuotes(state.src, start)
      if (close === -1)
        return false
      while (next < end && state.eMarks[next - 1] < close && state.sCount[next] >= state.blkIndent)
        next++
      raw = state.src.slice(start, state.eMarks[next - 1]).trimEnd()
    }
    if (!isSelfClosed(raw)) {
      // An HTML block can start on the preceding details close and swallow
      // the self-closing line. Stop before it, within this nonblank run.
      while (next < end && state.sCount[next] >= state.blkIndent) {
        const following = lineText(next)
        if (!following)
          return false
        if (/<\/details\s*>$/i.test(raw) && state.sCount[next] - state.blkIndent < 4
          && (isSelfClosed(following) || (/^<details(?:\s|$)/i.test(following) && findTagCloseIndexOutsideQuotes(following) === -1))) {
          break
        }
        raw = following
        next++
      }
      if (next >= end || state.sCount[next] < state.blkIndent)
        return false
    }
    if (!silent) {
      state.line = next
      const token = state.push('html_block', '', 0)
      token.map = [line, state.line]
      token.content = state.getLines(line, state.line, state.blkIndent, true)
    }
    return true
  }, { alt: ['paragraph', 'reference', 'blockquote'] })

  const configuredCustomTagSet = new Set<string>()
  if (options.customHtmlTags?.length) {
    for (const t of options.customHtmlTags) {
      const name = normalizeCustomHtmlTagName(t)
      if (!name)
        continue
      configuredCustomTagSet.add(name)
    }
  }
  const createRuleContext = (envTags: readonly unknown[]) => {
    const customTagSet = new Set(configuredCustomTagSet)
    for (const t of envTags) {
      const name = normalizeCustomHtmlTagName(String(t ?? ''))
      if (name)
        customTagSet.add(name)
    }

    // Same derivation the inline linkify guard uses, so both agree on which
    // tags are reconstructed as `html_inline`.
    const commonHtmlTags = createInlineHtmlTagSet(Array.from(customTagSet))
    const autoCloseInlineTagSet = new Set<string>(BASE_AUTO_CLOSE_INLINE_TAGS)
    for (const tag of customTagSet)
      autoCloseInlineTagSet.add(tag)

    const shouldMergeHtmlBlockTag = (tag: string) => customTagSet.has(tag) || !commonHtmlTags.has(tag) || BLOCK_LEVEL_HTML_TAGS.has(tag)

    return {
      autoCloseInlineTagSet,
      commonHtmlTags,
      customTagSet,
      shouldMergeHtmlBlockTag,
    }
  }
  const configuredContext = createRuleContext([])
  const getRuleContext = (state: unknown) => {
    const tags = (state as { env?: { __markstreamCustomHtmlTags?: readonly unknown[] } }).env?.__markstreamCustomHtmlTags
    return Array.isArray(tags) && tags.length ? createRuleContext(tags) : configuredContext
  }
  const getHtmlBlockCarrierContent = (token: MarkdownToken & { content?: string, children?: MarkdownToken[] }) => {
    if (token.type === 'html_block')
      return String(token.content ?? '')
    if (token.type !== 'inline' || !Array.isArray(token.children) || token.children.length !== 1)
      return ''
    const onlyChild = token.children[0]
    if (onlyChild?.type !== 'html_block')
      return ''
    return String(token.content ?? onlyChild.content ?? '')
  }
  const normalizeHtmlBlockCarrier = (
    token: MarkdownToken & { content?: string, children?: MarkdownToken[], raw?: string },
    content: string,
  ) => {
    token.type = 'html_block'
    token.content = content
    token.raw = content
    token.children = []
  }
  const stripLeadingLineSeparators = (content: string) => content.replace(/^(?:\r?\n)+/, '')
  const isIndentedCodeTrailingContent = (content: string) => /^(?: {4}|\t)/.test(content)
  const normalizeIndentedCodeTrailingContent = (content: string) => content.replace(/^(?: {4}|\t)/gm, '')
  const createTrailingContentTokens = (
    content: string,
    textMode: 'inline' | 'paragraph' | 'text',
  ): MarkdownToken[] => {
    const source = stripLeadingLineSeparators(content)
    if (!/\S/.test(source))
      return []

    if (isIndentedCodeTrailingContent(source)) {
      return [{
        type: 'code_block',
        content: normalizeIndentedCodeTrailingContent(source),
        raw: source,
      } as MarkdownToken]
    }

    const text = source.replace(/^[\t ]+/, '')
    if (!text)
      return []

    if (text.startsWith('<'))
      return [{ type: 'html_block', content: text } as MarkdownToken]

    const inlineToken = { type: 'inline', tag: '', nesting: 0, content: text, children: [{ type: 'text', content: text, raw: text }] } as MarkdownToken

    if (textMode === 'paragraph') {
      return [
        { type: 'paragraph_open', tag: 'p', nesting: 1 } as MarkdownToken,
        inlineToken,
        { type: 'paragraph_close', tag: 'p', nesting: -1 } as MarkdownToken,
      ]
    }

    if (textMode === 'text')
      return [{ type: 'text', content: text, raw: text } as MarkdownToken]

    return [inlineToken]
  }
  const getTrailingContentTextMode = (
    tokens: MarkdownToken[],
    index: number,
    fallback: 'inline' | 'paragraph' | 'text',
  ) => {
    return tokens[index - 1]?.type === 'paragraph_open' && tokens[index + 1]?.type === 'paragraph_close'
      ? 'inline'
      : fallback
  }
  const appendTrailingInlineContent = (
    token: MarkdownToken & { content?: string, children?: MarkdownToken[] },
    content: string,
  ) => {
    const source = stripLeadingLineSeparators(content)
    if (!/\S/.test(source) || token.type !== 'inline' || !Array.isArray(token.children))
      return false

    token.content = `${String(token.content ?? '')}${source}`
    token.children.push({ type: 'text', content: source, raw: source } as MarkdownToken)
    return true
  }
  // Streaming mid-state: suppress partial inline HTML in text tokens until the
  // tag is fully closed with `>`, then allow it to be tokenized as html_inline.
  md.core.ruler.after('inline', 'fix_html_inline_streaming', (state: unknown) => {
    const s = state as unknown as { tokens?: MarkdownToken[], env?: { __markstreamFinal?: boolean } }
    const toks = s.tokens ?? []
    const { commonHtmlTags, customTagSet } = getRuleContext(state)
    // A final parse has no more input coming, so an unterminated "<b" or
    // "</" must stay literal text instead of being swallowed as a mid-state.
    const allowIncompleteTags = s.env?.__markstreamFinal !== true
    for (const t of toks) {
      const tok = t as MarkdownToken & { children?: MarkdownToken[], content?: string, raw?: string }
      if (tok.type !== 'inline' || !Array.isArray(tok.children))
        continue

      // markdown-it-ts may emit inline tokens with empty children when the
      // content starts with an incomplete HTML-ish fragment like "<span ...".
      // In that case, synthesize a text token so we can suppress mid-states.
      const originalContent = String(tok.content ?? '')
      const sourceChildren = tok.children.length
        ? tok.children
        : (originalContent.includes('<')
            ? [{ type: 'text', content: originalContent, raw: originalContent } as MarkdownToken]
            : null)

      if (!sourceChildren)
        continue

      try {
        const fixed = fixStreamingHtmlInlineChildren(sourceChildren, commonHtmlTags, allowIncompleteTags)
        tok.children = fixed.children
        if (fixed.pendingBuffer) {
          const idx = originalContent.lastIndexOf(fixed.pendingBuffer)
          if (idx !== -1) {
            const trimmed = originalContent.slice(0, idx)
            tok.content = trimmed
            // keep raw in sync if present
            if (typeof tok.raw === 'string')
              tok.raw = trimmed
          }
        }
      }
      catch (e) {
        console.error('[applyFixHtmlInlineTokens] failed to fix streaming html inline', e)
      }
    }

    attachCustomHtmlSourceMeta(toks, customTagSet)
  })

  // Tokens inside an unclosed tag are folded into its opener. Rebuilding the
  // accumulated content and re-running the close search over it for every token
  // is quadratic: 400 unclosed one-line blocks (7 KB) measured ~1.1 s, and a
  // growing 3 KB message cost ~10 s of total render time. The content is joined
  // lazily instead, and the close search continues from the last token boundary.
  interface OpenHtmlTag {
    tag: string
    index: number
    token: MarkdownToken & { content?: string, loading?: boolean, children?: MarkdownToken[] }
    /** Content the opener had when it was pushed; appends live in `parts`. */
    base: string
    /** Appended chunks, each already prefixed with the joining newline. */
    parts: string[]
    /** Offset just past the opener's first `>`, or -1 while unknown. */
    openEnd: number
    /** Absolute offset through which `tag` tokens were counted. */
    scannedTo: number
    /** Nesting depth of `tag` at `scannedTo`. */
    depth: number
    /** Text after `scannedTo` that has no complete token yet. */
    pending: string
    /** Depth-0 close found in the opener itself; acted on at the next append. */
    deferredClose: { start: number, end: number } | null
    /** Recompute from the whole content when the increment cannot be trusted. */
    fullRescan: boolean
  }

  const closeTokenReCache = new Map<string, RegExp>()
  const getCloseTokenRe = (tag: string) => {
    let re = closeTokenReCache.get(tag)
    if (!re) {
      re = new RegExp(String.raw`<\s*(\/?)\s*${escapeTagForRegExp(tag)}(?=[\s>/])[^>]*>`, 'gi')
      closeTokenReCache.set(tag, re)
    }
    re.lastIndex = 0
    return re
  }

  const materializeOpenTag = (entry: OpenHtmlTag) => {
    if (entry.parts.length) {
      entry.base += entry.parts.join('')
      entry.parts.length = 0
      entry.token.content = entry.base
    }
    return entry.base
  }

  // Continue the close search from `entry.pending`, which starts at
  // `entry.scannedTo`. Equivalent to rescanning the accumulated content from
  // `openEnd + 1`, but it only walks text that was not consumed yet.
  const scanPendingForClose = (entry: OpenHtmlTag) => {
    const tokenRe = getCloseTokenRe(entry.tag)
    let match: RegExpExecArray | null
    let consumedTo = -1

    while ((match = tokenRe.exec(entry.pending)) !== null) {
      const raw = match[0] ?? ''
      const closing = !!match[1]
      const selfClosing = !closing && /\/\s*>$/.test(raw)

      if (closing) {
        if (entry.depth === 0) {
          const start = entry.scannedTo + match.index
          return { start, end: start + raw.length }
        }
        entry.depth--
      }
      else if (!selfClosing) {
        entry.depth++
      }
      consumedTo = match.index + raw.length
    }

    if (consumedTo >= 0) {
      entry.scannedTo += consumedTo
      entry.pending = entry.pending.slice(consumedTo)
    }

    // Text before the last `<` can never start a token, so drop it, and drop the
    // whole buffer when it holds no `<` at all - otherwise plain prose after an
    // unclosed tag would make every append re-scan the accumulated text (1600
    // paragraphs scanned 39.7M characters before this trim).
    const lastLt = entry.pending.lastIndexOf('<')
    if (lastLt === -1) {
      entry.scannedTo += entry.pending.length
      entry.pending = ''
    }
    else if (lastLt > 0) {
      entry.scannedTo += lastLt
      entry.pending = entry.pending.slice(lastLt)
    }

    return null
  }

  const createOpenHtmlTag = (tag: string, index: number, token: OpenHtmlTag['token'], content: string): OpenHtmlTag => {
    const openEnd = findTagCloseIndexOutsideQuotes(content)
    const entry: OpenHtmlTag = {
      tag,
      index,
      token,
      base: content,
      parts: [],
      openEnd,
      scannedTo: openEnd === -1 ? 0 : openEnd + 1,
      depth: 0,
      pending: '',
      deferredClose: null,
      fullRescan: openEnd === -1,
    }

    if (!entry.fullRescan && entry.scannedTo < content.length) {
      // Nested opens/closes inside the opener itself still move the depth. A
      // depth-0 close in there is only acted on once another token arrives,
      // which is what the previous per-append implementation did.
      entry.pending = content.slice(entry.scannedTo)
      const found = scanPendingForClose(entry)
      if (found)
        entry.deferredClose = found
    }

    return entry
  }

  const appendOpenTagChunk = (entry: OpenHtmlTag, chunk: string): { start: number, end: number } | null => {
    entry.parts.push(`\n${chunk}`)

    if (entry.deferredClose) {
      const close = entry.deferredClose
      entry.deferredClose = null
      materializeOpenTag(entry)
      return close
    }

    if (entry.fullRescan) {
      // The opener never revealed a `>`, so the search window has to be
      // re-derived. Rare (an html_block carrier always has a complete tag) and
      // kept exactly as the previous implementation behaved.
      const content = materializeOpenTag(entry)
      const openEnd = findTagCloseIndexOutsideQuotes(content)
      if (openEnd === -1)
        return null
      entry.openEnd = openEnd
      entry.scannedTo = openEnd + 1
      entry.depth = 0
      entry.pending = content.slice(entry.scannedTo)
      const found = scanPendingForClose(entry)
      entry.fullRescan = false
      return found
    }

    entry.pending += `\n${chunk}`
    return scanPendingForClose(entry)
  }

  // Fix certain single-token inline HTML cases by expanding into [openTag, text, closeTag]
  // This helps downstream inline parsers (e.g., <a>text</a>) to recognize inner text reliably.
  md.core.ruler.push('fix_html_inline_tokens', (state: unknown) => {
    const s = state as unknown as { tokens?: MarkdownToken[] }
    const toks = s.tokens ?? []
    const {
      autoCloseInlineTagSet,
      customTagSet,
      shouldMergeHtmlBlockTag,
    } = getRuleContext(state)

    // 有一些很特殊的场景，比如 html_block 开始 <thinking>，但是后面跟着很多段落,如果没匹配到</thinking>，中间的都应该合并为html_block的 content
    const tagStack: OpenHtmlTag[] = []
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i] as MarkdownToken & { content?: string, children: MarkdownToken[] }

      // If we're currently inside an unclosed custom-tag html_block, merge
      // everything (including other html_block tokens) into the opener until
      // the matching closing tag arrives.
      if (tagStack.length > 0) {
        const entry = tagStack[tagStack.length - 1]!
        if (i !== entry.index) {
          // Remove structural paragraph wrappers that can appear in stream mode.
          if (t.type === 'paragraph_open' || t.type === 'paragraph_close') {
            toks.splice(i, 1)
            i--
            continue
          }

          const chunk = String((t as MarkdownToken).content ?? (t as MarkdownToken).raw ?? '')

          if (chunk) {
            const closeRange = appendOpenTagChunk(entry, chunk)
            if (closeRange) {
              const mergedContent = materializeOpenTag(entry)
              const before = mergedContent.slice(0, closeRange.end)
              const after = mergedContent.slice(closeRange.end)

              entry.token.content = before
              entry.token.loading = false

              // Remove current token after merging.
              toks.splice(i, 1)
              // Close the stack before reinserting trailing content.
              tagStack.pop()
              const appendedTrailing = appendTrailingInlineContent(entry.token, after)
              const replacement = appendedTrailing
                ? []
                : createTrailingContentTokens(after, getTrailingContentTextMode(toks, i, 'paragraph'))
              if (replacement.length)
                toks.splice(i, 0, ...replacement)
              i--
              continue
            }

            if (entry.token.loading !== false)
              entry.token.loading = true
          }

          // Remove current token after merging.
          toks.splice(i, 1)
          i--
          continue
        }
      }

      const rawContent = getHtmlBlockCarrierContent(t)
      if (rawContent) {
        if (isNonElementHtmlBlock(rawContent))
          continue

        // Support both opening (<tag ...>) and closing (</tag>) blocks.
        const tag = (rawContent.match(/<\s*(?:\/\s*)?([^\s>/]+)/)?.[1] ?? '').toLowerCase()
        const isClosingTag = /^\s*<\s*\//.test(rawContent)

        // Merge configured custom tags and unknown HTML-like tags (e.g. <think>)
        // until their matching closing tag arrives. Also merge standard block
        // tags that markdown-it can split on blank lines, such as <details>.
        if (!tag || !shouldMergeHtmlBlockTag(tag))
          continue

        normalizeHtmlBlockCarrier(t, rawContent)

        if (!isClosingTag) {
          // 开始标签，入栈
          if (tag) {
            // If the html_block already contains its own closing tag, do NOT
            // push it onto the stack; otherwise we'd incorrectly merge the
            // following blocks into this html_block.
            // Only `closeRe` below is reachable with a tag that markdown-it did
            // not validate; `tag` here always comes from an opening tag, so
            // escaping it is defensive (a tag name must never reach the RegExp
            // compiler unescaped).
            const selfClosingRe = new RegExp(`^\\s*<\\s*${escapeTagForRegExp(tag)}\\b[^>]*\\/\\s*>`, 'i')
            if (!selfClosingRe.test(rawContent) && getTrailingCustomTagDepthInHtml(rawContent, tag) > 0)
              tagStack.push(createOpenHtmlTag(tag, i, t as unknown as OpenHtmlTag['token'], rawContent))
          }
        }
        else {
          // 结束标签：如果匹配到栈顶，则把 closing token 也合并进 opener 并删除自己
          if (tagStack.length > 0 && tag && tagStack[tagStack.length - 1]!.tag === tag) {
            const entry = tagStack[tagStack.length - 1]!
            entry.parts.push(`\n${rawContent}`)
            materializeOpenTag(entry)
            entry.token.loading = false
            tagStack.pop()

            // Remove current closing html_block token so it doesn't become a stray node.
            toks.splice(i, 1)
            i--
          }
        }
        continue
      }
      else if (tagStack.length > 0) {
        // 如果在标签栈中，说明是未闭合标签的内容，合并到上一个 html_block
        if (t.type === 'paragraph_open' || t.type === 'paragraph_close') {
          // 应该删除这些标签
          toks.splice(i, 1)
          i-- // 调整索引
          continue
        }
        const content = t.content || ''
        const entry = tagStack[tagStack.length - 1]!
        const CLOSING_TAG_REGEX = new RegExp(`<\\s*\\/\\s*${escapeTagForRegExp(entry.tag)}\\s*>`, 'i')
        const isClosingTag = CLOSING_TAG_REGEX.test(content)

        if (content) {
          // 插入到栈顶标签对应的 html_block 中
          entry.parts.push(`\n${content}`)
          materializeOpenTag(entry)
          // This path appends raw text without feeding the incremental close
          // scan, so the next append has to re-derive its window.
          entry.fullRescan = true
          if (entry.token.loading !== false)
            entry.token.loading = !isClosingTag
        }
        if (isClosingTag) {
          tagStack.pop()
        }
        // 删除当前 token
        toks.splice(i, 1)
        i-- // 调整索引
      }
      else {
        continue
      }
    }

    // Tags still open at the end never found their close, but their accumulated
    // content is what the renderer sees, so join it once here.
    for (const entry of tagStack)
      materializeOpenTag(entry)

    // Some custom tags (e.g. <thinking>) can be tokenized by markdown-it into
    // multiple top-level inline tokens, with the closing tag arriving in a
    // later inline token. Our inline parser can only match closing tags within
    // the same inline token's children list, so we merge such sequences here.
    if (customTagSet.size > 0) {
      const openReCache = new Map<string, RegExp>()
      const closeReCache = new Map<string, RegExp>()
      const getOpenRe = (tag: string) => {
        let r = openReCache.get(tag)
        if (!r) {
          r = new RegExp(`<\\s*${escapeTagForRegExp(tag)}\\b`, 'i')
          openReCache.set(tag, r)
        }
        return r
      }
      const getCloseRe = (tag: string) => {
        let r = closeReCache.get(tag)
        if (!r) {
          r = new RegExp(`<\\s*\\/\\s*${escapeTagForRegExp(tag)}\\s*>`, 'i')
          closeReCache.set(tag, r)
        }
        return r
      }

      const stack: Array<{ tag: string, index: number }> = []
      for (let i = 0; i < toks.length; i++) {
        const tok = toks[i] as MarkdownToken & { content?: string, children?: MarkdownToken[] }
        const content = String(tok.content ?? '')

        // If we're inside an unclosed custom tag, we may need to close it even
        // if the closing tag is emitted as html_block (markdown-it can do this).
        if (stack.length > 0) {
          const top = stack[stack.length - 1]
          const openTok = toks[top.index] as MarkdownToken & { content?: string, children?: MarkdownToken[] }

          // Close via an html_block token like "</thinking>"
          const htmlBlockCloseMatch = tok.type === 'html_block'
            ? getCloseRe(top.tag).exec(content)
            : null
          if (htmlBlockCloseMatch) {
            const closeEnd = htmlBlockCloseMatch.index + htmlBlockCloseMatch[0].length
            const closeContent = content.slice(0, closeEnd)
            const afterContent = content.slice(closeEnd)
            openTok.content = `${String(openTok.content ?? '')}\n${closeContent}`
            if (Array.isArray(openTok.children)) {
              openTok.children.push({
                type: 'html_inline',
                content: `</${top.tag}>`,
                raw: `</${top.tag}>`,
              } as MarkdownToken)
            }
            stack.pop()

            const appendedTrailing = appendTrailingInlineContent(openTok, afterContent)
            const replacement = appendedTrailing
              ? []
              : createTrailingContentTokens(afterContent, getTrailingContentTextMode(toks, i, 'paragraph'))
            if (replacement.length) {
              toks.splice(i, 1, ...replacement)
            }
            else {
              toks.splice(i, 1)
              i--
            }
            continue
          }

          // Only merge inline tokens; keep block structure intact.
          if (tok.type !== 'inline')
            continue

          const children = Array.isArray(tok.children) ? tok.children : []
          const closeChildIndex = findMatchingCloseChildIndex(children, top.tag)

          // If the closing tag is inside this inline token, merge up to it and
          // keep the trailing content as a new paragraph so it doesn't get
          // swallowed by the custom tag.
          if (closeChildIndex !== -1) {
            const beforeChildren = children.slice(0, closeChildIndex + 1)
            const afterChildren = children.slice(closeChildIndex + 1)

            const beforeText = beforeChildren
              .map((c: MarkdownToken) => String(c?.content ?? c?.raw ?? ''))
              .join('')

            // Only append the fragment up to and including the closing tag.
            openTok.content = `${String(openTok.content ?? '')}\n${beforeText}`
            if (Array.isArray(openTok.children))
              openTok.children.push(...beforeChildren)

            // Replace current token with trailing content when present.
            if (afterChildren.length) {
              const afterText = afterChildren.map((c: MarkdownToken) => String(c.content ?? c.raw ?? '')).join('')
              if (afterText.trim()) {
                const trimmed = afterText.replace(/^\s+/, '')
                if (appendTrailingInlineContent(openTok, afterText)) {
                  toks.splice(i, 1)
                  i--
                }
                else if (trimmed.startsWith('<')) {
                  toks.splice(i, 1, { type: 'html_block', content: trimmed } as MarkdownToken)
                }
                else {
                  const replacement = createTrailingContentTokens(afterText, getTrailingContentTextMode(toks, i, 'paragraph'))
                  toks.splice(i, 1, ...replacement)
                }
              }
              else {
                toks.splice(i, 1)
                i--
              }
            }
            else {
              toks.splice(i, 1)
              i--
            }

            stack.pop()
            continue
          }

          // No closing tag: merge everything and remove current inline token.
          openTok.content = `${String(openTok.content ?? '')}\n${content}`
          if (Array.isArray(openTok.children))
            openTok.children.push(...children)
          toks.splice(i, 1)
          i--
          continue
        }

        // Not inside: detect an opening custom tag that does not close within this token.
        if (tok.type !== 'inline')
          continue
        const children = Array.isArray(tok.children) ? tok.children : []
        for (const tag of customTagSet) {
          const trailingOpenDepth = children.length
            ? getTrailingOpenDepth(children, tag)
            : (getOpenRe(tag).test(content) && !getCloseRe(tag).test(content) ? 1 : 0)
          if (trailingOpenDepth > 0) {
            stack.push({ tag, index: i })
            break
          }
        }
      }
    }

    // Defensive cleanup: some edge cases can end up with an orphan
    // paragraph_close token (without a matching paragraph_open) after
    // core-stage token mutations. Drop such invalid closes so downstream
    // consumers don't see stray paragraph_close.
    {
      let depth = 0
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i] as MarkdownToken
        if (t.type === 'paragraph_open') {
          depth++
          continue
        }
        if (t.type === 'paragraph_close') {
          if (depth > 0) {
            depth--
          }
          else {
            toks.splice(i, 1)
            i--
          }
        }
      }
    }

    for (let i = 0; i < toks.length; i++) {
      const t = toks[i] as MarkdownToken & { content?: string, children: MarkdownToken[], loading?: boolean }
      if (t.type === 'html_block') {
        // A closing token can also contain a sibling or a second close.
        // Keep the first close independent even before the next tag is complete.
        const rawTag = /^\s*<\/details\s*>\s*<(?:[A-Z!?]|\/details\s*>)/i.test(t.content ?? '')
          ? 'details'
          : t.content?.match(/<([^\s>/]+)/)?.[1] ?? ''
        const tag = rawTag.toLowerCase()

        // Special tags: comments, doctypes, processing instructions
        // These should not be modified
        if (tag.startsWith('!') || tag.startsWith('?')) {
          t.loading = false
          continue
        }

        // Custom tags (configured by user): keep as html_block
        // These are handled specially to support streaming and structured nodes
        if (customTagSet.has(tag)) {
          const raw = String(t.content ?? '')
          const openEnd = findTagCloseIndexOutsideQuotes(raw)
          const closeRange = openEnd === -1
            ? null
            : findMatchingCloseRangeInHtml(raw, tag, openEnd + 1)
          const hasClose = !!closeRange
          t.loading = hasClose ? false : t.loading !== undefined ? t.loading : true

          const endTagIndex = closeRange?.start ?? -1
          const closeLen = closeRange ? closeRange.end - closeRange.start : 0

          if (endTagIndex !== -1) {
            // Found a closing tag - extract inner content and trim
            const rawForNode = raw.slice(0, endTagIndex + closeLen)
            let inner = ''
            if (openEnd !== -1 && openEnd < endTagIndex) {
              inner = raw.slice(openEnd + 1, endTagIndex)
            }

            // Create structured node with inner content
            t.children = [
              {
                type: tag,
                content: inner,
                raw: rawForNode,
                attrs: [],
                tag,
                loading: false,
              },
            ] as MarkdownToken[]

            // Update token content
            t.content = rawForNode
            ;(t as MarkdownToken).raw = rawForNode

            // Insert trailing content as a new token if present
            const afterContent = raw.slice(endTagIndex + closeLen) || ''
            const replacement = createTrailingContentTokens(afterContent, 'text')
            if (replacement.length)
              toks.splice(i + 1, 0, ...replacement)
          }
          else {
            // No closing tag yet (streaming mid-state)
            t.children = [
              {
                type: tag,
                content: '',
                raw,
                attrs: [],
                tag,
                loading: true,
              },
            ] as MarkdownToken[]
          }

          continue
        }

        // Common block tags: skip conversion to inline
        if (['br', 'hr', 'img', 'input', 'link', 'meta', 'div', 'p', 'ul', 'li'].includes(tag))
          continue

        // A self-closing details and an adjacent tag can share one HTML
        // token. Split before matching closes, including a partial tag at
        // the stream edge. Plain inline text still belongs to this token.
        if (tag === 'details' && /^\s*<details(?=[\s/])/i.test(t.content ?? '')) {
          const content = t.content ?? ''
          const end = findTagCloseIndexOutsideQuotes(content) + 1
          if (end && /\/\s*>$/.test(content.slice(0, end))) {
            const tail = content.slice(end).trimStart()
            if (tail.startsWith('<')) {
              const map = splitTokenLines(t, content.slice(0, content.length - tail.length))
              t.content = content.slice(0, end)
              toks.splice(i + 1, 0, { type: 'html_block', content: tail, map } as MarkdownToken)
            }
          }
        }

        // Other HTML tags: convert to inline type for better handling
        // Parse attributes and check for closing tag
        t.type = 'inline'
        const attrs: [string, string][] = []
        const attrRegex = /\s([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
        let match
        while ((match = attrRegex.exec(t.content || '')) !== null) {
          const attrName = match[1]
          const attrValue = match[2] || match[3] || match[4] || ''
          attrs.push([attrName, attrValue])
        }

        const raw = String(t.content ?? '')
        // `tag` here can be any `<...` run in the block: an html_block that
        // starts with a closing tag takes its name from the following text.
        // Escaping is what keeps author-controlled text out of the compiler.
        const closeRe = new RegExp(`<\\/\\s*${escapeTagForRegExp(tag)}\\s*>`, 'i')
        const closeMatch = closeRe.exec(raw)
        let endTagIndex = closeMatch ? closeMatch.index : -1
        let closeLen = closeMatch ? closeMatch[0].length : 0
        // The first textual close may be nested or inside inline code.
        // In that case use the same boundary as the structure pass.
        if (closeMatch && tag === 'details' && /^\s*<details\b/i.test(raw)) {
          const block = findNextHtmlBlockFromSource(raw, tag, 0)
          endTagIndex = block?.closeStart ?? -1
          closeLen = block?.closeStart != null ? block.end - block.closeStart : 0
        }

        if (endTagIndex !== -1) {
          // Found a closing tag - split content
          const rawForNode = raw.slice(0, endTagIndex + closeLen)
          const afterContent = raw.slice(endTagIndex + closeLen) || ''
          const afterTrimmed = afterContent.replace(/^\s+/, '')

          // Create html_block child node
          t.children = [
            {
              type: 'html_block',
              content: rawForNode,
              tag,
              loading: false,
            },
          ] as MarkdownToken[]

          // Update token content
          t.content = rawForNode
          ;(t as MarkdownToken).raw = rawForNode

          // Insert trailing content as a new token if present
          if (afterTrimmed) {
            const map = splitTokenLines(t, raw.slice(0, raw.length - afterTrimmed.length))
            toks.splice(i + 1, 0, afterTrimmed.startsWith('<')
              ? ({ type: 'html_block', content: afterTrimmed, map } as MarkdownToken)
              : ({ type: 'text', content: afterTrimmed, raw: afterTrimmed, map } as MarkdownToken))
          }
        }
        else {
          // No closing tag - streaming mid-state
          t.children = [
            {
              type: 'html_block',
              content: t.content,
              tag,
              loading: true,
            },
          ] as MarkdownToken[]
        }
        continue
      }
      if (!t || t.type !== 'inline')
        continue

      // 修复children 是单个 html_inline的场景
      if (t.children.length === 2 && t.children[0].type === 'html_inline') {
        // 补充一个闭合标签
        const rawTag = t.children[0].content?.match(/<([^\s>/]+)/)?.[1] ?? ''
        const tag = rawTag.toLowerCase()
        const second = t.children[1] as MarkdownToken
        const secondCloseTag = String(second?.content ?? '').match(/^<\s*\/\s*([^\s>]+)/)?.[1]?.toLowerCase() ?? ''
        // Already a complete open+close pair: don't append another closing tag.
        if (second?.type === 'html_inline' && secondCloseTag === tag)
          continue
        // 如果是常见的 inline标签（含用户自定义），则只追加结尾标签，否则转换成 html_block
        if (autoCloseInlineTagSet.has(tag)) {
          t.children[0].loading = true
          t.children[0].tag = tag
          t.children.push({
            type: 'html_inline',
            tag,
            loading: true,
            content: `</${tag}>`,
          } as MarkdownToken)
        }
        else {
          t.children = [
            {
              type: 'html_block',
              loading: true,
              tag,
              content: String(t.children[0]?.content ?? '') + String(t.children[1]?.content ?? ''),
            } as MarkdownToken,
          ]
        }
        continue
      }
      else if (t.children.length === 3 && t.children[0].type === 'html_inline' && t.children[2].type === 'html_inline') {
        const rawTag = t.children[0].content?.match(/<([^\s>/]+)/)?.[1] ?? ''
        const tag = rawTag.toLowerCase()
        // 如果是常见的 inline标签（含用户自定义），则不处理，否则转换成 html_block
        if (autoCloseInlineTagSet.has(tag))
          continue
        t.children = [
          {
            type: 'html_block',
            loading: false,
            tag,
            content: t.children.map(ct => ct.content).join(''),
          } as MarkdownToken,
        ]
        continue
      }
      // Only handle pathological cases where inline content is a single HTML-ish chunk
      if (!t.content?.startsWith('<') || (t as MarkdownToken).children?.length !== 1)
        continue

      const raw = String(t.content)
      const htmlToken = t as unknown as { children: Array<{ type: string, content: string }> }
      const onlyChild = htmlToken.children[0] as { type?: string, content?: string } | undefined

      // Keep literal text untouched (e.g. malformed "<robot=xxx>..."), but still
      // suppress dangling "<tag" mid-states to avoid streaming jitter.
      if (onlyChild?.type !== 'html_inline') {
        if (/^<\s*(?:\/\s*)?[A-Z][\w:-]*\s*$/i.test(raw))
          htmlToken.children.length = 0
        continue
      }

      const strictTagName = String(onlyChild.content ?? raw).match(STRICT_OPEN_TAG_NAME_AT_START_RE)?.[1]?.toLowerCase() ?? ''
      if (!strictTagName)
        continue

      const selfClosing = /\/\s*>\s*$/.test(raw)
      const isVoid = selfClosing || VOID_TAGS.has(strictTagName)

      if (isVoid) {
        // For void/self-closing tags, keep a single html_inline token
        htmlToken.children = [
          { type: 'html_inline', content: raw },
        ]
        continue
      }
      htmlToken.children.length = 0
    }
  })
}
