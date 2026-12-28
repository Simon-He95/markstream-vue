import type { MarkdownToken } from '../../types'
import { ESCAPABLE_PUNCTUATION } from './literal-text-helpers'

const WHITESPACE_RE = /\s/u
const ASCII_PUNCTUATION_RE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/
const UNICODE_PUNCTUATION_RE = /\p{P}/u
const SYMBOL_RE = /[\p{S}\p{Cs}]/u
const CJK_OPENING_PUNCTUATION_RE = /^[\x22\x27《「『【〔〖〘〚〈（［｛“‘﹁﹃﹙﹛﹝]$/u
const CJK_CLOSING_PUNCTUATION_RE = /^[\x22\x27》」』】〕〗〙〛〉）］｝”’﹂﹄﹚﹜﹞]$/u

/** A run of this many asterisks is usually a masked value, such as `PIN: ****`. */
export const MIN_MASK_LENGTH = 4

export function countUnescapedAsterisks(str: string): number {
  let count = 0
  let i = 0
  while (i < str.length) {
    if (str[i] === '\\' && i + 1 < str.length && str[i + 1] === '*') {
      i += 2 // skip escaped asterisk
      continue
    }
    if (str[i] === '*')
      count++
    i++
  }
  return count
}

function countAsterisks(str: unknown) {
  return typeof str === 'string' ? str.split('*').length - 1 : 0
}

function countSourceAsterisks(token: MarkdownToken) {
  if (/^(?:em|strong)_(?:open|close)$/.test(token.type))
    return countAsterisks(token.markup)
  if (token.type === 'link')
    return countAsterisks(token.raw)

  let count = countAsterisks(token.content)
  for (const [, value] of token.attrs ?? [])
    count += countAsterisks(value)
  return count
}

export interface AsteriskSourceMap {
  /** For each asterisk in the source, whether it is written as `\*`. */
  escaped: boolean[]
  /** For each token, the number of source asterisks before it. */
  starts: number[]
}

/**
 * Match the asterisks of `tokens` to the source by their position among all
 * asterisks of the run, as the token content no longer has the backslashes.
 * Returns null when nothing is escaped, or when the tokens do not account for
 * every source asterisk.
 */
export function createAsteriskSourceMap(raw: string | undefined, tokens: MarkdownToken[]): AsteriskSourceMap | null {
  if (!raw?.includes('\\*'))
    return null

  const escaped: boolean[] = []
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\') {
      i++
      if (raw[i] === '*')
        escaped.push(true)
    }
    else if (raw[i] === '*') {
      escaped.push(false)
    }
  }

  const starts: number[] = []
  let total = 0
  for (const token of tokens) {
    starts.push(total)
    total += countSourceAsterisks(token)
  }
  return total === escaped.length ? { escaped, starts } : null
}

/** Whether every asterisk of the text token at `index` is written as `\*` in the source. */
export function hasOnlyEscapedAsterisks(map: AsteriskSourceMap | null, tokens: MarkdownToken[], index: number): boolean {
  if (!map)
    return false

  const start = map.starts[index]
  const own = map.escaped.slice(start, start + countAsterisks(tokens[index]?.content))
  return own.length > 0 && own.every(Boolean)
}

/**
 * `content` is the text token at `index`, or what is left of it. Returns it with
 * a backslash before each asterisk that is written as `\*` in the source, and
 * before each backslash. Returns undefined when the source is not known.
 */
export function restoreAsteriskEscapes(map: AsteriskSourceMap | null, tokens: MarkdownToken[], index: number, content: string): string | undefined {
  const tokenContent = tokens[index]?.content
  if (!map || typeof tokenContent !== 'string' || !tokenContent.endsWith(content))
    return undefined

  let asterisk = map.starts[index] + countAsterisks(tokenContent) - countAsterisks(content)
  return content.replace(/[\\*]/g, char => char === '\\' || map.escaped[asterisk++] ? `\\${char}` : char)
}

/** The part of a source from `restoreAsteriskEscapes` that belongs to `start`..`end` of its text. */
export function sliceEscapedSource(source: string, start: number, end: number) {
  let sourceStart = 0
  let sourceIndex = 0
  for (let index = 0; index < end; index++) {
    if (index === start)
      sourceStart = sourceIndex
    sourceIndex += source[sourceIndex] === '\\' ? 2 : 1
  }
  return source.slice(sourceStart, sourceIndex)
}

export function findNextUnescapedAsterisk(rawContent: string | undefined, startContentIndex = 0): number {
  if (!rawContent)
    return -1

  let contentIndex = 0

  for (let rawIndex = 0; rawIndex < rawContent.length; rawIndex++) {
    const char = rawContent[rawIndex]
    const nextChar = rawContent[rawIndex + 1]

    if (char === '\\' && nextChar && ESCAPABLE_PUNCTUATION.has(nextChar)) {
      if (nextChar === '*' && contentIndex >= startContentIndex) {
        contentIndex++
        rawIndex++
        continue
      }

      contentIndex++
      rawIndex++
      continue
    }

    if (char === '*' && contentIndex >= startContentIndex)
      return contentIndex

    contentIndex++
  }

  return -1
}

function isWhitespaceChar(ch?: string) {
  return !!ch && WHITESPACE_RE.test(ch)
}

function isPunctuationChar(ch?: string) {
  return !!ch && (ASCII_PUNCTUATION_RE.test(ch) || UNICODE_PUNCTUATION_RE.test(ch))
}

function isCjkOpeningPunctuation(ch?: string, previous?: string) {
  return !!ch
    && !!previous
    && /^\p{Script=Han}$/u.test(previous)
    && CJK_OPENING_PUNCTUATION_RE.test(ch)
}

function isCjkClosingPunctuation(ch?: string, next?: string) {
  return !!ch
    && !!next
    && /^[\p{L}\p{N}]$/u.test(next)
    && CJK_CLOSING_PUNCTUATION_RE.test(ch)
}

export function isEmphasisOpenDelimiter(content: string, index: number) {
  const prev = index > 0 ? content[index - 1] : undefined
  const next = content[index + 1]

  if (!next || isWhitespaceChar(next))
    return false

  return !(isPunctuationChar(next) && !isCjkOpeningPunctuation(next, prev) && !!prev && !isWhitespaceChar(prev) && !isPunctuationChar(prev))
}

function isEmphasisCloseDelimiter(content: string, index: number) {
  const prev = index > 0 ? content[index - 1] : undefined
  const next = content[index + 1]

  if (!prev || isWhitespaceChar(prev))
    return false

  return !(isPunctuationChar(prev) && !isCjkClosingPunctuation(prev, next) && !!next && !isWhitespaceChar(next) && !isPunctuationChar(next))
}

/** `\*` and references such as `&#42;`, `&#x2a;` or `&ast;` give an asterisk that is text. */
const LITERAL_ASTERISK_SOURCE_RE = /\\\*|&(?:#0{0,5}42|#[xX]0{0,4}2[aA]|(?:mid)?ast);/

const ASTERISK_REFERENCE_RE = /&(?:#0{0,5}42|#[xX]0{0,4}2[aA]|(?:mid)?ast);/

interface EmphasisClose {
  index: number
  sawInvalidClose: boolean
}

/**
 * A mask must not change which asterisk closes emphasis before it. Returns the
 * close that is found without the mask rules, if it comes before any mask.
 */
function findCloseBeforeMask(rawContent: string, content: string, startContentIndex: number): EmphasisClose | undefined {
  // Without references and escapes both lookups see the same text.
  if (!/[&\\]/.test(rawContent))
    return undefined

  const close = findNextUnescapedEmphasisClose(rawContent, content, startContentIndex)
  if (close.index === -1 || content[close.index] !== '*')
    return undefined

  const maskIndex = content.indexOf('*'.repeat(MIN_MASK_LENGTH), startContentIndex)
  return maskIndex === -1 || close.index < maskIndex ? close : undefined
}

/**
 * Count the single asterisks between `start` and `end` that open emphasis and do
 * not close there. With `rawContent`, asterisks written as `\*` are left out.
 */
function countOpenEmphasis(rawContent: string | undefined, content: string, start: number, end: number) {
  const next = (from: number) => rawContent ? findNextUnescapedAsterisk(rawContent, from) : content.indexOf('*', from)
  let open = 0
  let following = -1
  for (let index = next(start); index !== -1 && index < end; index = following) {
    following = next(index + 1)
    if (following === index + 1)
      return 0
    if (open && isEmphasisCloseDelimiter(content, index))
      open--
    else if (isEmphasisOpenDelimiter(content, index))
      open++
  }
  return open
}

export function findNextUnescapedEmphasisClose(
  rawContent: string | undefined,
  content: string,
  startContentIndex = 0,
  hasMask = false,
): EmphasisClose {
  // References change the length of the source, so a mask is looked up in the
  // text, unless only the source shows which asterisks are literal.
  const usesSource = !!rawContent
    && (!hasMask || content[startContentIndex - 1] !== '*' || LITERAL_ASTERISK_SOURCE_RE.test(rawContent))
  if (hasMask && rawContent && !usesSource) {
    const close = findCloseBeforeMask(rawContent, content, startContentIndex)
    if (close)
      return close
  }
  let searchIndex = startContentIndex
  let sawInvalidClose = false

  while (searchIndex < content.length) {
    const closeIndex = usesSource
      ? findNextUnescapedAsterisk(rawContent, searchIndex)
      : content.indexOf('*', searchIndex)

    if (closeIndex === -1)
      break

    const mask = hasMask ? getAsteriskRunInfo(content, closeIndex) : undefined
    const isMask = !!mask && mask.len >= MIN_MASK_LENGTH
    if (isMask) {
      if (canMaskClose(mask) && canPairAsteriskRuns(getAsteriskRunInfo(content, startContentIndex - 1), mask)) {
        // The first asterisks close the emphasis inside this one.
        const inner = rawContent && ASTERISK_REFERENCE_RE.test(rawContent)
          ? 0
          : countOpenEmphasis(rawContent?.includes('\\*') ? rawContent : undefined, content, startContentIndex, closeIndex)
        return { index: closeIndex + (inner < mask.len ? inner : 0), sawInvalidClose }
      }
    }
    else if (isEmphasisCloseDelimiter(content, closeIndex)) {
      return { index: closeIndex, sawInvalidClose }
    }

    sawInvalidClose = true
    searchIndex = closeIndex + (isMask ? mask.len : 1)
  }

  return { index: -1, sawInvalidClose }
}

export function isStrongOpenDelimiter(content: string, index: number) {
  const prev = index > 0 ? content[index - 1] : undefined
  const next = content[index + 2]

  if (!next || isWhitespaceChar(next))
    return false

  return !(isPunctuationChar(next) && !isCjkOpeningPunctuation(next, prev) && !!prev && !isWhitespaceChar(prev) && !isPunctuationChar(prev))
}

function isStrongCloseDelimiter(content: string, index: number) {
  const prev = index > 0 ? content[index - 1] : undefined
  const next = content[index + 2]

  if (!prev || isWhitespaceChar(prev))
    return false

  return !(isPunctuationChar(prev) && !isCjkClosingPunctuation(prev, next) && !!next && !isWhitespaceChar(next) && !isPunctuationChar(next))
}

/**
 * Find the `**` that closes the strong span opened at `openIndex`. With a mask on
 * either side the whole run decides, as in CommonMark: a mask does not close
 * itself, and the last two asterisks of ` ****` cannot close.
 */
export function findNextStrongClose(content: string, openIndex: number, hasMask = false) {
  const open = hasMask ? getAsteriskRunInfo(content, openIndex) : undefined
  let searchIndex = openIndex + (open && open.len >= MIN_MASK_LENGTH ? open.len : 2)
  let sawInvalidClose = false

  while (searchIndex < content.length) {
    const closeIndex = content.indexOf('**', searchIndex)
    if (closeIndex === -1)
      break

    if (open) {
      const run = getAsteriskRunInfo(content, closeIndex)
      if (open.len >= MIN_MASK_LENGTH || run.len >= MIN_MASK_LENGTH) {
        if (canMaskClose(run) && canPairAsteriskRuns(open, run))
          return { index: closeIndex, sawInvalidClose }
        if (!isSeparateMask(run))
          sawInvalidClose = true
        searchIndex = closeIndex + run.len
        continue
      }
    }

    if (isStrongCloseDelimiter(content, closeIndex))
      return { index: closeIndex, sawInvalidClose }

    sawInvalidClose = true
    searchIndex = closeIndex + 2
  }

  return { index: -1, sawInvalidClose }
}

const WORD_CHAR_RE = /[\p{L}\p{N}]/u
const WORD_ONLY_RE = /^[\p{L}\p{N}]+$/u

export function isWordChar(ch?: string) {
  if (!ch)
    return false
  return WORD_CHAR_RE.test(ch)
}

export function isWordOnly(text: string) {
  if (!text)
    return false
  return WORD_ONLY_RE.test(text)
}

export function getAsteriskRunInfo(content: string, start: number) {
  let end = start
  while (end < content.length && content[end] === '*')
    end++
  const prev = start > 0 ? content[start - 1] : undefined
  const next = end < content.length ? content[end] : undefined
  return {
    len: end - start,
    prev,
    next,
    intraword: isWordChar(prev) && isWordChar(next),
  }
}

type AsteriskRunInfo = ReturnType<typeof getAsteriskRunInfo>

/** CommonMark counts symbols such as `¥` as punctuation too. Half of a surrogate pair is most likely an emoji. */
function isPunctuationOrSymbol(ch?: string) {
  return isPunctuationChar(ch) || (!!ch && SYMBOL_RE.test(ch))
}

/** Whether a mask, or a run that would close one, can close as a whole. */
function canMaskClose({ len, prev, next }: AsteriskRunInfo) {
  if (!prev || isWhitespaceChar(prev))
    return false

  // `**“text”**text` closes in CJK text, but `****"****1234` is two masks.
  const closesCjkText = len < MIN_MASK_LENGTH && isCjkClosingPunctuation(prev, next)
  return !(isPunctuationOrSymbol(prev) && !closesCjkText && !!next && !isWhitespaceChar(next) && !isPunctuationOrSymbol(next))
}

/** Whether a mask can open as a whole. */
export function canMaskOpen({ prev, next }: AsteriskRunInfo) {
  return !!next && !isWhitespaceChar(next)
    && !(isPunctuationOrSymbol(next) && !!prev && !isWhitespaceChar(prev) && !isPunctuationOrSymbol(prev))
}

/** CommonMark: a run with text, or with punctuation, on both sides can both open and close. */
function isTwoSidedAsteriskRun({ prev, next }: AsteriskRunInfo) {
  return !!prev && !isWhitespaceChar(prev) && !!next && !isWhitespaceChar(next)
    && isPunctuationOrSymbol(prev) === isPunctuationOrSymbol(next)
}

/** CommonMark: with a run that can both open and close, the lengths must not add up to a multiple of 3. */
function canPairAsteriskRuns(open: AsteriskRunInfo, close: AsteriskRunInfo) {
  return (open.len + close.len) % 3 !== 0
    || open.len % 3 === 0
    || (!isTwoSidedAsteriskRun(open) && !isTwoSidedAsteriskRun(close))
}

/** Whether nothing follows this mask that it could open. */
export function isSeparateMask({ len, next }: AsteriskRunInfo) {
  return len >= MIN_MASK_LENGTH && (!next || isWhitespaceChar(next))
}

export function findLiteralIntrawordAsteriskRunPairEnd(content: string) {
  let index = content.indexOf('**')
  if (index === -1)
    return -1

  const runs: Array<{ start: number, end: number }> = []

  while (index !== -1 && index < content.length) {
    const info = getAsteriskRunInfo(content, index)
    const end = index + info.len
    if (info.len >= 2 && info.intraword)
      runs.push({ start: index, end })
    index = content.indexOf('**', end)
  }

  for (let i = 0; i < runs.length - 1; i++) {
    const current = runs[i]
    const next = runs[i + 1]
    const inner = content.slice(current.end, next.start)
    if (!isWordOnly(inner))
      return next.end
  }

  return -1
}

export function isTripleAsteriskInnerText(text: string) {
  return !!text && text.trim() === text && /^[\p{L}\p{N}\s]+$/u.test(text)
}

export function findTripleAsteriskClose(content: string, start: number) {
  let searchIndex = start

  while (searchIndex < content.length) {
    const index = content.indexOf('***', searchIndex)
    if (index === -1)
      return -1

    const info = getAsteriskRunInfo(content, index)
    if (info.len >= 3)
      return index

    searchIndex = index + info.len
  }

  return -1
}
