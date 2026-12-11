import type { ParseContext } from '../parse-context'
import type { ParserRuntime, SafeMarkdownCustomHtmlCheckpoint, SafeMarkdownGroundScannerState } from '../runtime'
import { normalizeCustomHtmlTags } from '../../customHtmlTags'
import { STANDARD_BLOCK_HTML_TAGS } from '../../htmlTags'
import { findTagCloseIndexOutsideQuotes } from '../../htmlTagUtils'
import {
  consumeMarkdownIndent,
  countRepeatedChar,
  findCodeSpanCloseIndex,
  isEscapedDelimiterAt,
  matchMarkdownFenceMarker,
} from '../markdown-context'
import {
  createLatexSplitMathScanner,
  getStreamingAdmonitionOpenTailReplacement,
  stripPendingExplicitMathTail,
} from './boundary-state'
import { normalizeStreamingCustomHtmlSource } from './custom-html-preprocess'

const SAFE_MARKDOWN_WINDOW_MARGIN = 1024
const SAFE_MARKDOWN_WINDOW_OVERLAP = 16
const CUSTOM_HTML_CHECKPOINT_ADVANCE_WINDOW = 512
const CUSTOM_HTML_CHECKPOINT_TAIL_MARGIN = 96

function detachSlicedString(str: string): string {
  if (str.length < 13)
    return str
  const copy = str[0] + str.slice(1)
  copy.indexOf('\0')
  return copy
}

function isHtmlTagNameCharCode(code: number) {
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 95
    || code === 45
    || code === 58
  )
}

function parseLineStartBlockTag(line: string, tagSet: ReadonlySet<string>) {
  if (line[0] !== '<')
    return null
  let index = 1
  while (index < line.length && (line[index] === ' ' || line[index] === '\t'))
    index++
  const closing = line[index] === '/'
  if (closing) {
    index++
    while (index < line.length && (line[index] === ' ' || line[index] === '\t'))
      index++
  }
  const nameStart = index
  while (index < line.length && isHtmlTagNameCharCode(line.charCodeAt(index)))
    index++
  if (index === nameStart)
    return null
  const tag = line.slice(nameStart, index).toLowerCase()
  if (!tagSet.has(tag))
    return null
  const boundary = line[index]
  if (boundary && boundary !== ' ' && boundary !== '\t' && boundary !== '>' && boundary !== '/')
    return null
  const tagEnd = findTagCloseIndexOutsideQuotes(line)
  if (tagEnd === -1)
    return null
  let beforeEnd = tagEnd - 1
  while (beforeEnd >= 0 && (line[beforeEnd] === ' ' || line[beforeEnd] === '\t'))
    beforeEnd--
  return {
    closing,
    tag,
    selfClosing: !closing && line[beforeEnd] === '/',
    after: line.slice(tagEnd + 1),
  }
}

function hasSameLineTagClose(after: string, tag: string) {
  if (!after.includes('</'))
    return false
  const lower = after.toLowerCase()
  let idx = 0
  while (idx < lower.length) {
    const closeStart = lower.indexOf('</', idx)
    if (closeStart === -1)
      return false
    idx = closeStart + 2
    while (idx < lower.length && (lower[idx] === ' ' || lower[idx] === '\t'))
      idx++
    if (lower.startsWith(tag, idx)) {
      const boundary = lower[idx + tag.length]
      if (!boundary || boundary === ' ' || boundary === '\t' || boundary === '>')
        return true
    }
  }
  return false
}

function updateTagStack(stack: string[], info: { closing: boolean, tag: string, selfClosing: boolean, after: string }) {
  if (info.closing) {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i] === info.tag) {
        stack.length = i
        break
      }
    }
  }
  else if (!info.selfClosing && !hasSameLineTagClose(info.after, info.tag)) {
    stack.push(info.tag)
  }
}

function createGroundScannerState(): SafeMarkdownGroundScannerState {
  return {
    scannedOffset: 0,
    inFence: false,
    fenceChar: '',
    fenceLen: 0,
    inDollarMath: false,
    inBracketMath: false,
    inComment: false,
    inDeclaration: false,
    inPI: false,
    customBlockStack: [],
    standardHtmlStack: [],
    lineBuffer: '',
    lastGroundBlankOffset: 0,
    lastGroundBlankPrevLineEnd: 0,
  }
}

function scanGroundMathDelimitersOnLine(line: string, state: SafeMarkdownGroundScannerState) {
  let i = 0
  while (i < line.length) {
    if (state.inDollarMath) {
      if (line.startsWith('$$', i) && !isEscapedDelimiterAt(line, i)) {
        state.inDollarMath = false
        i += 2
      }
      else {
        i++
      }
      continue
    }
    if (state.inBracketMath) {
      if (line.startsWith('\\]', i) && !isEscapedDelimiterAt(line, i)) {
        state.inBracketMath = false
        i += 2
      }
      else {
        i++
      }
      continue
    }
    const ch = line[i]
    if (ch === '`' && !isEscapedDelimiterAt(line, i)) {
      const runLen = countRepeatedChar(line, i, '`')
      const closeIdx = findCodeSpanCloseIndex(line, i + runLen, runLen)
      if (closeIdx === -1)
        break
      i = closeIdx + runLen
      continue
    }
    if (ch === '\\' && line[i + 1] === '[' && !isEscapedDelimiterAt(line, i)) {
      state.inBracketMath = true
      i += 2
      continue
    }
    if (ch === '$' && line[i + 1] === '$' && !isEscapedDelimiterAt(line, i)) {
      state.inDollarMath = true
      i += 2
      continue
    }
    i++
  }
}

function advanceGroundScanner(
  state: SafeMarkdownGroundScannerState,
  source: string,
  customTagSet: ReadonlySet<string>,
) {
  let idx = state.scannedOffset
  while (idx < source.length) {
    const nl = source.indexOf('\n', idx)
    if (nl === -1)
      break

    const lineEnd = nl > idx && source.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
    const line = source.slice(idx, lineEnd)

    const fenceMatch = matchMarkdownFenceMarker(line)
    if (fenceMatch && !state.inDollarMath && !state.inBracketMath) {
      if (state.inFence) {
        if (
          fenceMatch.markerChar === state.fenceChar
          && fenceMatch.markerLen >= state.fenceLen
          && /^\s*$/.test(fenceMatch.rest)
        ) {
          state.inFence = false
          state.fenceChar = ''
          state.fenceLen = 0
        }
      }
      else {
        state.inFence = true
        state.fenceChar = fenceMatch.markerChar
        state.fenceLen = fenceMatch.markerLen
      }
    }
    else if (!state.inFence) {
      if (state.inDollarMath || state.inBracketMath || line.includes('$$') || line.includes('\\['))
        scanGroundMathDelimitersOnLine(line, state)

      if (!state.inDollarMath && !state.inBracketMath) {
        const indent = consumeMarkdownIndent(line)
        if (indent) {
          const rest = line.slice(indent.index)
          if (state.inComment) {
            state.inComment = !rest.includes('-->')
          }
          else if (state.inDeclaration) {
            state.inDeclaration = !rest.includes('>')
          }
          else if (state.inPI) {
            state.inPI = !rest.includes('?>')
          }
          else if (rest.startsWith('<!--')) {
            state.inComment = !rest.includes('-->')
          }
          else if (rest.startsWith('<?')) {
            state.inPI = !rest.includes('?>')
          }
          else if (rest.startsWith('<!')) {
            state.inDeclaration = !rest.includes('>')
          }
          else if (rest[0] === '<') {
            const customInfo = parseLineStartBlockTag(rest, customTagSet)
            if (customInfo) {
              updateTagStack(state.customBlockStack, customInfo)
            }
            else {
              const stdInfo = parseLineStartBlockTag(rest, STANDARD_BLOCK_HTML_TAGS)
              if (stdInfo)
                updateTagStack(state.standardHtmlStack, stdInfo)
            }
          }
        }
      }
    }

    let blank = true
    for (let k = 0; k < line.length; k++) {
      const c = line.charCodeAt(k)
      if (c !== 32 && c !== 9) {
        blank = false
        break
      }
    }

    if (
      blank
      && !state.inFence
      && !state.inDollarMath
      && !state.inBracketMath
      && !state.inComment
      && !state.inDeclaration
      && !state.inPI
      && state.customBlockStack.length === 0
      && state.standardHtmlStack.length === 0
    ) {
      state.lastGroundBlankPrevLineEnd = idx
      state.lastGroundBlankOffset = nl + 1
    }

    idx = nl + 1
  }

  state.scannedOffset = idx
}
// Find the same earliest line break as (?:^|\n)\s*, without retrying at
// every blank line when the marker is followed by ordinary text.
function findMarkerLineStart(source: string, marker: number, requireNewline = false) {
  const whitespaceStart = source.slice(0, marker).trimEnd().length
  if (whitespaceStart === 0 && !requireNewline)
    return 0
  const newline = source.indexOf('\n', whitespaceStart)
  return newline !== -1 && newline < marker ? newline : -1
}

function scanDigitsBackward(source: string, end: number) {
  let start = end
  while (source.charCodeAt(start - 1) >= 48 && source.charCodeAt(start - 1) <= 57)
    start--
  return start
}

function recoverStreamingTail(source: string) {
  if (source.endsWith('- *'))
    return `${source.slice(0, -1)}\\*`

  const trimmed = source.trimEnd()
  const end = trimmed.length
  const last = trimmed[end - 1]
  let marker = end - 1

  if (last === '-' && trimmed[marker - 1] === '-') {
    marker--
  }
  else if (last === '*' || last === '+') {
    const start = findMarkerLineStart(source, marker, true)
    if (start !== -1)
      return `${source.slice(0, start)}\n`
    if (last === '+')
      return source

    while (trimmed[marker - 1] === '*')
      marker--
    if (end - marker <= 3) {
      const prefixEnd = trimmed.slice(0, marker).trimEnd().length
      if (prefixEnd < marker && (trimmed[prefixEnd - 1] === '.' || trimmed[prefixEnd - 1] === ')')) {
        const digits = scanDigitsBackward(trimmed, prefixEnd - 1)
        if (digits < prefixEnd - 1 && findMarkerLineStart(source, digits) !== -1)
          return trimmed.slice(0, marker) + '\\*'.repeat(end - marker)
      }
    }
    return source
  }
  else if (last === '.' || last === ')') {
    marker = scanDigitsBackward(trimmed, marker)
    if (marker === end - 1)
      return source
  }
  else if (last >= '0' && last <= '9') {
    marker = scanDigitsBackward(trimmed, end)
    if (marker === 0 || source.slice(0, marker).trim() === '')
      return source
  }
  else if (last === '[' || last === '(') {
    if (trimmed[marker - 1] !== '\n' || !/^\n*$/.test(source.slice(end)))
      return source
    while (trimmed[marker - 3] === '\n' && trimmed[marker - 1] === '\n' && (trimmed[marker - 2] === '[' || trimmed[marker - 2] === '('))
      marker -= 2
    return `${source.slice(0, marker - 1)}\n`
  }
  else if (last !== '-' && last !== '>') {
    return source
  }

  const start = findMarkerLineStart(source, marker)
  if (start === -1)
    return source
  return source[start] === '\n' ? `${source.slice(0, start)}\n` : ''
}

/**
 * Cached streaming safe-markdown transform, owned by the parser runtime.
 *
 * Fragment parses bypass this top-level cache and use a full transform.
 */
function transformStreamingSafeMarkdown(
  source: string,
  isFinal: boolean,
  options: ParseContext,
) {
  // Reconstruct transport-split LaTeX commands ONLY inside open math contexts
  // ($...$ / $$...$$ / \[...\]). The previous version rewrote every soft line
  // break followed by `abla|eq|ot|exists`, which corrupted ordinary prose
  // ("First.\nother things" gained a literal backslash-n and merged
  // paragraphs). A bare CR (the \rho/\right split) cannot occur in prose, so
  // that reconstruction stays ungated.
  let safeMarkdown = source.replace(/([^\\])\r(ight|ho)/g, '$1\\r$2')
  const latexSplitMathScanner = createLatexSplitMathScanner(safeMarkdown)
  safeMarkdown = safeMarkdown.replace(/([^\\])\r?\n(abla|eq|ot|exists)/g, (full, before, cmd, offset) => {
    // Consume up to (not including) the newline at offset+1: the $ that opens
    // math may sit anywhere on this line, including as its last char.
    latexSplitMathScanner.scanTo(offset + 1)
    const shouldReconstruct = latexSplitMathScanner.inMath()
    // Consume the newline itself: single-$ math is line-scoped and resets.
    latexSplitMathScanner.scanTo(offset + full.length)
    return shouldReconstruct ? `${before}\\n${cmd}` : full
  })

  if (!isFinal)
    safeMarkdown = recoverStreamingTail(safeMarkdown)

  if (!isFinal) {
    // The tolerant-math boundary scan is applied by the caller to the full
    // document (it carries incremental fence/math state across commits).
    safeMarkdown = getStreamingAdmonitionOpenTailReplacement(safeMarkdown, options.customHtmlTags) ?? safeMarkdown
  }

  safeMarkdown = normalizeStreamingCustomHtmlSource(safeMarkdown, options.customHtmlTags, isFinal)

  return safeMarkdown
}

export function getSafeMarkdown(runtime: ParserRuntime, sourceMarkdown: string, isFinal: boolean, options: ParseContext) {
  const mode = `${isFinal ? 'final' : 'stream'}:${(options.customHtmlTags ?? []).join(',')}`
  const previous = options.isFragment ? undefined : runtime.safeMarkdown

  const update = !isFinal && !options.isFragment && runtime.chunkUpdate?.source === sourceMarkdown
    ? runtime.chunkUpdate
    : undefined
  const tailLength = SAFE_MARKDOWN_WINDOW_MARGIN + SAFE_MARKDOWN_WINDOW_OVERLAP
  // A cached tail exists only while preprocessing leaves the raw source intact.
  let rawTail: string | undefined
  let noMathBoundaryOpener = false
  let safeMarkdown: string
  let extendsPreviousSafeMarkdown = false
  let nextCustomHtmlCheckpoint: SafeMarkdownCustomHtmlCheckpoint | undefined
  if (
    // Append-only streaming fast path: only the appended tail can introduce
    // new mid-state markers, and the prefix of the previous safe markdown was
    // already transformed identically. Transform a tail window of the RAW
    // source (old tail margin + appended chunk) and stitch it onto the cached
    // prefix, avoiding O(doc) regex scans on every commit (quadratic total
    // for long streaming documents).
    !isFinal
    && !options.customHtmlTags?.length
    && previous
    && previous.mode === mode
    && sourceMarkdown.length >= previous.source.length
    && runtime.sourceExtends(previous.source, sourceMarkdown)
  ) {
    // The window cut MUST be a raw-source index. The previous implementation
    // cut `previous.safeMarkdown` at a safeMarkdown index but sliced the raw
    // source with it: any char-inserting fix earlier in the document (e.g.
    // `\n(abla|eq|ot|exists)` / `\r(ight|ho)`) made the two index spaces
    // diverge and silently dropped/repeated chars at the seam.
    const windowStart = Math.max(0, previous.source.length - tailLength)
    const cachedTail = previous.unchangedRawTail
    const window = update && update.previous === previous.source && cachedTail !== undefined
      ? cachedTail + update.chunk
      : sourceMarkdown.slice(windowStart)
    const transformed = transformStreamingSafeMarkdown(window, isFinal, options)
    // Overlap verification: the part of the window that overlaps the previous
    // source (its first `previous.source.length - windowStart` chars) must be
    // byte-identical to the previous safe markdown tail. A re-transform of
    // unchanged source is deterministic, so equality proves the overlap region
    // had no char-inserting fixes (which would shift the seam) AND that the
    // appended chunk did not complete a cross-boundary fix (e.g. a trailing
    // `\r` followed by an appended `ight`). Any divergence falls back to a
    // full-document transform, which is always correct.
    const overlapLength = previous.source.length - windowStart
    const overlapOk = transformed.length >= overlapLength
      && transformed.slice(0, overlapLength) === (cachedTail ?? previous.safeMarkdown.slice(-overlapLength))
    if (overlapOk) {
      extendsPreviousSafeMarkdown = true
      if (transformed === window && (cachedTail !== undefined || previous.safeMarkdown === previous.source)) {
        safeMarkdown = sourceMarkdown
        rawTail = window.slice(-tailLength)
        if (previous.noMathBoundaryOpener !== false) {
          const mathWindow = previous.noMathBoundaryOpener ? window : sourceMarkdown
          noMathBoundaryOpener = !mathWindow.includes('$$') && !mathWindow.includes('\\[')
        }
        if (update && update.previous === previous.source)
          update.safeChunk = update.chunk
      }
      else {
        safeMarkdown = previous.safeMarkdown.slice(0, previous.safeMarkdown.length - overlapLength) + transformed
      }
    }
    else {
      safeMarkdown = transformStreamingSafeMarkdown(sourceMarkdown, isFinal, options)
    }
  }
  else if (
    !isFinal
    && !options.isFragment
    && options.customHtmlTags?.length
    && previous
    && previous.mode === mode
    && previous.customHtmlCheckpoint
    && sourceMarkdown.length >= previous.source.length
    && runtime.sourceExtends(previous.source, sourceMarkdown)
  ) {
    const customTagSet = new Set(normalizeCustomHtmlTags(options.customHtmlTags))
    const checkpoint = previous.customHtmlCheckpoint
    advanceGroundScanner(checkpoint.scanner, sourceMarkdown, customTagSet)

    const rawCut = checkpoint.rawOffset
    const safeCut = checkpoint.safeOffset
    const window = rawCut === 0 ? sourceMarkdown : detachSlicedString(sourceMarkdown.slice(rawCut))
    const transformedTail = transformStreamingSafeMarkdown(window, isFinal, options)

    let overlapOk = true
    const prevSafeTailLen = previous.safeMarkdown.length - safeCut
    if (rawCut > 0 && prevSafeTailLen > 64) {
      const checkLen = Math.min(256, prevSafeTailLen - 64)
      overlapOk = transformedTail.length >= checkLen
        && transformedTail.slice(0, checkLen) === previous.safeMarkdown.slice(safeCut, safeCut + checkLen)
    }

    if (overlapOk) {
      safeMarkdown = rawCut === 0
        ? transformedTail
        : previous.safeMarkdown.slice(0, safeCut) + transformedTail
      if (
        transformedTail.length >= prevSafeTailLen
        && transformedTail.startsWith(previous.safeMarkdown.slice(safeCut))
      ) {
        extendsPreviousSafeMarkdown = true
      }

      // Advance ground-state checkpoint once the active window grows past threshold.
      const candidateRawOffset = checkpoint.scanner.lastGroundBlankOffset
      if (
        sourceMarkdown.length - rawCut >= CUSTOM_HTML_CHECKPOINT_ADVANCE_WINDOW
        && candidateRawOffset > rawCut
        && candidateRawOffset <= sourceMarkdown.length - CUSTOM_HTML_CHECKPOINT_TAIL_MARGIN
      ) {
        const nextWindow = detachSlicedString(sourceMarkdown.slice(candidateRawOffset))
        const transformedNextWindow = transformStreamingSafeMarkdown(nextWindow, isFinal, options)
        if (
          transformedNextWindow.length >= 64
          && transformedTail.length > transformedNextWindow.length
          && transformedTail.endsWith(transformedNextWindow)
        ) {
          checkpoint.rawOffset = candidateRawOffset
          checkpoint.safeOffset = safeCut + (transformedTail.length - transformedNextWindow.length)
        }
      }
      nextCustomHtmlCheckpoint = checkpoint
    }
    else {
      safeMarkdown = transformStreamingSafeMarkdown(sourceMarkdown, isFinal, options)
      const freshScanner = createGroundScannerState()
      advanceGroundScanner(freshScanner, sourceMarkdown, customTagSet)
      nextCustomHtmlCheckpoint = { rawOffset: 0, safeOffset: 0, scanner: freshScanner }
    }
  }
  else {
    safeMarkdown = transformStreamingSafeMarkdown(sourceMarkdown, isFinal, options)
    if (!isFinal && !options.isFragment && !options.customHtmlTags?.length && safeMarkdown === sourceMarkdown) {
      rawTail = sourceMarkdown.slice(-tailLength)
      noMathBoundaryOpener = !sourceMarkdown.includes('$$') && !sourceMarkdown.includes('\\[')
    }
    else if (!isFinal && !options.isFragment && options.customHtmlTags?.length) {
      const customTagSet = new Set(normalizeCustomHtmlTags(options.customHtmlTags))
      const freshScanner = createGroundScannerState()
      advanceGroundScanner(freshScanner, sourceMarkdown, customTagSet)
      nextCustomHtmlCheckpoint = { rawOffset: 0, safeOffset: 0, scanner: freshScanner }
    }
  }

  // The tolerant-math boundary scan carries incremental fence/math state in
  // its own cache keyed by md, so it must always run on the full document
  // (not a tail window) — otherwise pre-window math openers would be
  // invisible and ambiguous tails would not be hidden.
  if (!isFinal) {
    // A verified overlap proves the transformed prefix is unchanged. A math
    // truncation can preserve that proof only if it leaves the entire prefix.
    if (extendsPreviousSafeMarkdown && previous)
      runtime.rememberSourceExtension(previous.safeMarkdown, safeMarkdown)
    const unstrippedLength = safeMarkdown.length
    safeMarkdown = stripPendingExplicitMathTail(safeMarkdown, runtime, !options.isFragment)
    if (safeMarkdown.length < unstrippedLength) {
      rawTail = undefined
      if (update)
        update.safeChunk = undefined
    }
    if (extendsPreviousSafeMarkdown && previous
      && safeMarkdown.length < unstrippedLength && safeMarkdown.length >= previous.safeMarkdown.length) {
      runtime.rememberSourceExtension(previous.safeMarkdown, safeMarkdown)
    }
  }

  if (!options.isFragment) {
    runtime.safeMarkdown = {
      source: sourceMarkdown,
      safeMarkdown,
      mode,
      unchangedRawTail: rawTail,
      noMathBoundaryOpener: rawTail === undefined ? undefined : noMathBoundaryOpener,
      cannotBeStandaloneHtml: (rawTail !== undefined || nextCustomHtmlCheckpoint !== undefined) && (
        (extendsPreviousSafeMarkdown && previous?.cannotBeStandaloneHtml)
        || (!previous?.cannotBeStandaloneHtml && /^\s*[^<\s]/.test(safeMarkdown))
      ),
      customHtmlCheckpoint: nextCustomHtmlCheckpoint,
    }
  }
  return safeMarkdown
}
