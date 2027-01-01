import type { MarkdownToken, ParsedNode, TextNode } from '../../types'
import type { InlineParseState } from './inline-parser-state'
import { getDelimiterText, hasOnlyLiteralAsterisks } from '../../plugins/literalAsterisks'
import { getOpenBacktick } from '../../plugins/literalBackticks'
import {
  countUnescapedAsterisks,
  createAsteriskSourceMap,
  findLiteralIntrawordAsteriskRunPairEnd,
  findNextStrongClose,
  findNextUnescapedEmphasisClose,
  findTripleAsteriskClose,
  getAsteriskRunInfo,
  isEmphasisOpenDelimiter,
  isStrongOpenDelimiter,
  isTripleAsteriskInnerText,
  isWordChar,
  isWordOnly,
  maskEscapedAsterisks,
} from './delimiter-helpers'
import { parseEmphasisToken } from './emphasis-parser'
import {
  handleInlineImageContent,
  handleInlineLinkContent,
  isMarkdownLinkBeforeLinkifiedUrl,
  recoverOuterImageLinkFromRawText,
  recoverOuterImageLinkMidStateFromText,
} from './link-image-recovery'
import {
  getInlineTextMarkerFlags,
  hasEscapedMarkup,
  INLINE_CANDIDATE_MARKERS,
  INLINE_TEXT_MARKER_ASTERISK,
  INLINE_TEXT_MARKER_BACKTICK,
  INLINE_TEXT_MARKER_BANG,
  INLINE_TEXT_MARKER_CLOSE_BRACKET,
  INLINE_TEXT_MARKER_DOLLAR,
  INLINE_TEXT_MARKER_OPEN_BRACKET,
  INLINE_TEXT_MARKER_OPEN_PAREN,
  stripTrailingMidStateMarker,
} from './literal-text-helpers'
import { parseStrongToken } from './strong-parser'
import { parseTextToken } from './text-parser'

function isCurrentStreamToken(state: InlineParseState, token: MarkdownToken) {
  return token === state.tokens[state.index]
}

function getAsteriskSyntax(state: InlineParseState, token: MarkdownToken, content: string) {
  const syntax = getDelimiterText(state.tokens[state.index], content)
  if (syntax !== content || !isCurrentStreamToken(state, token))
    return syntax
  if (state.asteriskSourceMap === undefined)
    state.asteriskSourceMap = createAsteriskSourceMap(state.raw, state.tokens)
  return state.asteriskSourceMap ? maskEscapedAsterisks(state.asteriskSourceMap, state.index, content) : content
}

function isLiteralAsteriskText(state: InlineParseState, content: string) {
  return state.options.hasLiteralAsterisks || hasOnlyLiteralAsterisks(state.tokens[state.index], content)
}

function hasAsteriskMask(state: InlineParseState, content: string) {
  if (state.raw == null)
    return state.options.hasAsteriskMask || content.includes('****')
  if (!state.options.hasAsteriskMask)
    return false
  // Pairing may have consumed part of a run at either edge of this token.
  return content.includes('****')
    || (content.startsWith('*') && state.tokens[state.index - 1]?.markup?.startsWith('*'))
    || (content.endsWith('*') && state.tokens[state.index + 1]?.markup?.startsWith('*'))
}

function handleEmphasis(state: InlineParseState, content: string, token: MarkdownToken): boolean | string {
  if (!content.includes('*') || isLiteralAsteriskText(state, content))
    return false
  if (hasAsteriskMask(state, content)) {
    // The tokenizer already paired the delimiters. Decoded text can contain
    // escaped stars, so only preview an unfinished span confirmed by the source.
    const source = state.options.final ? '' : state.raw ?? ''
    if (source && /^(?:[^*]*\s)?\*{4,}\s/.test(content)) {
      const end = content.lastIndexOf('****') + 4
      const opener = /\s(\*{1,2})(?=[\p{L}\p{N}])/u.exec(content.slice(end))
      const mask = opener && /(?:^|\s)\*{4,}(?=\s)/.exec(source)
      if (mask) {
        const start = end + opener.index + 1
        const suffix = content.slice(start)
        const markerLength = opener[1].length
        const at = source.indexOf(opener[0] + suffix[markerLength], mask.index + mask[0].length)
        const nested = suffix.indexOf('*', markerLength)
        let typed = at !== -1
        if (typed && nested !== -1) {
          // Compare the body up to the next source star. Decoding the star
          // itself would let an escape or character reference open a span.
          const from = at + opener[0].length
          const to = source.indexOf('*', from)
          const raw = source.slice(from, to)
          const body = suffix.slice(markerLength, nested)
          const unescape = state.options.markdownIt?.utils.unescapeAll
          typed = to !== -1 && (raw === body || (typeof unescape === 'function' && unescape(raw) === body))
        }
        if (typed) {
          const tail = { type: 'text', content: suffix, raw: suffix } as MarkdownToken
          const options = { ...state.options, hasAsteriskMask: false }
          const nodes = state.parseInlineTokens([tail], suffix, undefined, options)
          if (nodes[0]?.type === 'strong' || nodes[0]?.type === 'emphasis') {
            state.pushText(content.slice(0, start))
            for (const node of nodes)
              state.pushParsed(node)
            state.index++
            return true
          }
        }
      }
    }
    if (!state.requireClosingStrong && source.startsWith('**') && /^\*\*[^*\s][^*]*\s\*{4,}(?:\s|$)/.test(content)) {
      const inner = content.slice(2)
      state.pushParsed({ type: 'strong', children: [{ type: 'text', content: inner, raw: inner }], raw: content })
    }
    else {
      state.pushText(content)
    }
    state.index++
    return true
  }
  // `\*` is literal text, also when the run has other inline tokens.
  const syntax = getAsteriskSyntax(state, token, content)
  if (syntax !== content && !syntax.includes('*'))
    return false

  // This fallback span is outside the mask, even if a sibling token contained one.
  const hasLiteralBackticks = state.options.hasLiteralBackticks || getOpenBacktick(state.tokens[state.index]) !== undefined
  let spanOptions = state.options.hasAsteriskMask || hasLiteralBackticks
    ? { ...state.options, hasAsteriskMask: false, hasLiteralBackticks }
    : state.options
  const rawSource = isCurrentStreamToken(state, token) && state.tokens.length === 1
    ? state.raw
    : String(token.content ?? '')
  const markerCandidates: Array<{
    type: 'strong' | 'emphasis'
    index: number
  }> = []
  const literalIntrawordRunPairEnd = findLiteralIntrawordAsteriskRunPairEnd(content)
  if (literalIntrawordRunPairEnd !== -1) {
    state.pushText(content.slice(0, literalIntrawordRunPairEnd), content.slice(0, literalIntrawordRunPairEnd))
    const afterContent = content.slice(literalIntrawordRunPairEnd)
    if (afterContent)
      return afterContent
    state.index++
    return true
  }
  const strongIndex = syntax.indexOf('**')
  if (strongIndex !== -1)
    markerCandidates.push({ type: 'strong', index: strongIndex })
  if (/\*[^*]/.test(content)) {
    const idx = syntax.indexOf('*')
    if (idx !== -1)
      markerCandidates.push({ type: 'emphasis', index: idx })
  }
  markerCandidates.sort((a, b) => {
    if (a.index !== b.index)
      return a.index - b.index
    if (a.type === b.type)
      return 0
    // Prefer `**` over `*` when both point at the same run.
    if (a.type === 'strong')
      return -1
    if (b.type === 'strong')
      return 1
    return 0
  })
  const nextMarker = markerCandidates[0]
  if (!nextMarker)
    return false

  // strong (**)
  // Note: markdown-it may sometimes leave `**...**` as a plain text token
  // (e.g. when wrapping inline HTML like `<font>...</font>`). In that case,
  // we still want to recognize and parse the first strong pair.
  if (nextMarker.type === 'strong') {
    const openIdx = nextMarker.index
    const beforeText = openIdx > -1 ? content.slice(0, openIdx) : ''
    if (beforeText) {
      state.pushText(beforeText, beforeText)
    }
    if (openIdx === -1) {
      state.index++
      return true
    }
    // Check if the leading ** are from escaped asterisks
    // by checking if the raw markdown has \* at the corresponding position
    if (state.raw && openIdx === 0) {
      // Find where this content would start in raw
      // We need to check if the position in raw has \*
      let rawHasEscapedAsteriskAtStart = false
      let asteriskCount = 0
      // Count how many asterisks are at the start of content
      while (asteriskCount < content.length && content[asteriskCount] === '*') {
        asteriskCount++
      }
      // Check if raw has \* at the beginning (accounting for escaped backslashes)
      if (state.raw.startsWith('\\*')) {
        rawHasEscapedAsteriskAtStart = true
      }
      // If raw starts with escaped asterisks, don't parse as strong
      if (rawHasEscapedAsteriskAtStart) {
        // Check if all asterisks in content prefix are escaped in raw
        let escapedCount = 0
        let j = 0
        while (j < state.raw.length && escapedCount < asteriskCount) {
          if (state.raw[j] === '\\' && j + 1 < state.raw.length && state.raw[j + 1] === '*') {
            escapedCount += 1
            j += 2
          }
          else if (state.raw[j] === '*') {
            // Found unescaped asterisk, stop checking
            break
          }
          else {
            j++
          }
        }
        // If all leading asterisks in content are escaped in raw, treat as text
        if (escapedCount >= 2) {
          state.pushText(content, content)
          state.index++
          return true
        }
      }
    }
    // Fallback check: count asterisks in content vs unescaped asterisks in raw
    // This handles cases like `需方：\*\*\*\*\*\*有限公司`
    if (state.raw) {
      const contentAsteriskCount = (content.match(/\*/g) || []).length
      const rawAsteriskCount = countUnescapedAsterisks(state.raw)
      if (contentAsteriskCount > rawAsteriskCount) {
        state.pushText(content.slice(beforeText.length), content.slice(beforeText.length))
        state.index++
        return true
      }
    }
    const runInfo = getAsteriskRunInfo(content, openIdx)
    if (runInfo.len >= 3) {
      const closeIndex = findTripleAsteriskClose(content, openIdx + runInfo.len)
      if (closeIndex !== -1) {
        const inner = content.slice(openIdx + runInfo.len, closeIndex)
        if (isTripleAsteriskInnerText(inner)) {
          const { node } = parseStrongToken([
            { type: 'strong_open', tag: 'strong', content: '', markup: '**', info: '', meta: null },
            { type: 'em_open', tag: 'em', content: '', markup: '*', info: '', meta: null },
            { type: 'text', tag: '', content: inner, markup: '', info: '', meta: null },
            { type: 'em_close', tag: 'em', content: '', markup: '*', info: '', meta: null },
            { type: 'strong_close', tag: 'strong', content: '', markup: '**', info: '', meta: null },
          ], 0, state.parseInlineTokens, state.raw, spanOptions)
          state.resetCurrentTextNode()
          state.pushParsed(node)
          const afterContent = content.slice(closeIndex + 3)
          if (afterContent)
            return afterContent
          state.index++
          return true
        }
      }
    }
    if (!isStrongOpenDelimiter(content, openIdx)) {
      let cutEnd = openIdx + runInfo.len
      if (!rawSource?.includes('\\*')) {
        while (cutEnd < content.length) {
          const nextStar = content.indexOf('*', cutEnd)
          if (nextStar === -1)
            break
          const nextRun = getAsteriskRunInfo(content, nextStar)
          const runEnd = nextStar + nextRun.len
          if (state.options?.final !== true && runEnd === content.length) {
            cutEnd = nextStar
            break
          }
          if (nextRun.len >= 3) {
            cutEnd = nextStar
            break
          }
          if (nextRun.len === 2) {
            if (isStrongOpenDelimiter(content, nextStar)) {
              cutEnd = nextStar
              break
            }
            cutEnd = runEnd
            continue
          }
          if (isEmphasisOpenDelimiter(content, nextStar)) {
            cutEnd = nextStar
            break
          }
          cutEnd = runEnd
        }
      }
      const literalRun = content.slice(openIdx, cutEnd)
      state.pushText(literalRun, literalRun)
      const afterContent = content.slice(cutEnd)
      if (afterContent)
        return afterContent
      state.index++
      return true
    }
    const close = findNextStrongClose(content, openIdx + 2)
    let inner = ''
    let after = ''
    if (close.index !== -1) {
      inner = content.slice(openIdx + 2, close.index)
      after = content.slice(close.index + 2)
      const closeIdx = close.index
      const closeRunInfo = getAsteriskRunInfo(content, closeIdx)
      if (runInfo.intraword
        && closeRunInfo.intraword
        && !isWordOnly(inner)) {
        state.pushText(content.slice(beforeText.length), content.slice(beforeText.length))
        state.index++
        return true
      }
      if (!inner && runInfo.len >= 4 && runInfo.intraword) {
        state.pushText(content.slice(beforeText.length), content.slice(beforeText.length))
        state.index++
        return true
      }
    }
    else {
      // no closing pair found: decide behavior based on strict option.
      // A final parse is authoritative: an unmatched `**` opener is literal
      // text, matching the emphasis branch below (`state.options?.final`).
      if (state.requireClosingStrong || close.sawInvalidClose || state.options?.final) {
        state.pushText(content.slice(beforeText.length), content.slice(beforeText.length))
        state.index++
        return true
      }
      if (runInfo.intraword) {
        state.pushText(content.slice(beforeText.length), content.slice(beforeText.length))
        state.index++
        return true
      }
      // 非严格模式（原行为）：mid-state, take rest as inner
      inner = content.slice(openIdx + 2)
      after = ''
    }
    // Special case: if the matched strong is empty (e.g., `****`) and the
    // remaining content is also just asterisks, treat the entire thing as text
    // to avoid creating empty strong nodes from escaped asterisks.
    if (!inner && /^\*+$/.test(after)) {
      // The entire content is just asterisks, treat as text
      state.pushText(content, content)
      state.index++
      return true
    }
    const { node } = parseStrongToken([
      { type: 'strong_open', tag: 'strong', content: '', markup: '**', info: '', meta: null },
      { type: 'text', tag: '', content: inner, markup: '', info: '', meta: state.tokens[state.index].meta },
      { type: 'strong_close', tag: 'strong', content: '', markup: '**', info: '', meta: null },
    ], 0, state.parseInlineTokens, state.raw, spanOptions)
    state.resetCurrentTextNode()
    state.pushParsed(node)
    if (after)
      return after
    state.index++
    return true
  }
  // emphasis (*)
  if (nextMarker.type === 'emphasis') {
    let idx = nextMarker.index
    if (idx === -1)
      idx = 0
    const _text = content.slice(0, idx)
    if (_text) {
      state.pushText(_text, _text)
    }
    if (!isEmphasisOpenDelimiter(content, idx)) {
      let cutEnd = idx + 1
      if (!rawSource?.includes('\\*')) {
        while (cutEnd < content.length) {
          const nextStar = content.indexOf('*', cutEnd)
          if (nextStar === -1)
            break
          if (strongIndex !== -1 && nextStar >= strongIndex) {
            cutEnd = nextStar
            break
          }
          const nextRun = getAsteriskRunInfo(content, nextStar)
          const runEnd = nextStar + nextRun.len
          if (state.options?.final !== true && runEnd === content.length) {
            cutEnd = nextStar
            break
          }
          if (nextRun.len >= 2 || isEmphasisOpenDelimiter(content, nextStar)) {
            cutEnd = nextStar
            break
          }
          cutEnd = runEnd
        }
      }
      const literalChunk = content.slice(idx, cutEnd)
      state.pushText(literalChunk, literalChunk)
      const afterContent = content.slice(cutEnd)
      if (afterContent)
        return afterContent
      state.index++
      return true
    }
    const runInfo = getAsteriskRunInfo(content, idx)
    const close = findNextUnescapedEmphasisClose(syntax, content, idx + 1)
    const closeIndex = close.index
    const nextInlineToken = state.tokens[state.index + 1]
    if (state.options?.final
      && nextInlineToken?.type === 'em_open'
      && closeIndex !== -1
      && content.slice(idx + 1, closeIndex).trim() !== content.slice(idx + 1, closeIndex)) {
      state.pushText(content.slice(idx), content.slice(idx))
      state.index++
      return true
    }
    if (closeIndex === -1 && (close.sawInvalidClose || state.options?.final || runInfo.intraword || !isWordChar(content[idx + 1]))) {
      state.pushText(content.slice(idx), content.slice(idx))
      state.index++
      return true
    }
    const emphasisContent = closeIndex > -1
      ? content.slice(idx + 1, closeIndex)
      : content.slice(idx + 1)
    if (closeIndex === -1 && hasOnlyLiteralAsterisks(state.tokens[state.index], emphasisContent))
      spanOptions = { ...spanOptions, hasLiteralAsterisks: true }
    const { node } = parseEmphasisToken([
      { type: 'em_open', tag: 'em', content: '', markup: '*', info: '', meta: null },
      { type: 'text', tag: '', content: emphasisContent, markup: '', info: '', meta: state.tokens[state.index].meta },
      { type: 'em_close', tag: 'em', content: '', markup: '*', info: '', meta: null },
    ], 0, state.parseInlineTokens, spanOptions)
    state.resetCurrentTextNode()
    state.pushParsed(node)
    if (closeIndex !== -1 && closeIndex < content.length - 1) {
      const afterContent = content.slice(closeIndex + 1)
      if (afterContent)
        return afterContent
    }
    state.index++
    return true
  }
  return false
}

function handleEmphasisBeforeCode(state: InlineParseState, content: string, token: MarkdownToken) {
  const handled = handleEmphasis(state, content, token)
  if (typeof handled === 'string') {
    handleTextToken(state, { type: 'text', content: handled, raw: handled } as MarkdownToken)
    return true
  }
  return handled
}

/** Only a run of the same length closes a code span: `` `a`` `` is still open. */
function findBacktickRun(content: string, length: number, from: number) {
  for (let start = content.indexOf('`', from); start !== -1;) {
    let end = start + 1
    while (content[end] === '`')
      end++
    if (end - start === length)
      return start
    start = content.indexOf('`', end)
  }
  return -1
}

function handleInlineCodeContent(state: InlineParseState, content: string, _token: MarkdownToken): boolean | string {
  // Need at least one backtick to consider inline code
  if (!content.includes('`'))
    return false
  const open = getOpenBacktick(state.tokens[state.index])
  const findFirstUnescapedBacktick = (src: string) => {
    // The tokenizer knows which backticks are escaped. What is left of the
    // token around an open code span has only literal ones.
    if (open)
      return isCurrentStreamToken(state, _token) && open.content.endsWith(src) ? Math.max(open.index - open.content.length + src.length, -1) : -1
    if (state.options.hasLiteralBackticks)
      return -1
    for (let idx = 0; idx < src.length; idx++) {
      if (src[idx] !== '`')
        continue
      let slashCount = 0
      for (let j = idx - 1; j >= 0 && src[j] === '\\'; j--)
        slashCount++
      if (slashCount % 2 === 0)
        return idx
    }
    return -1
  }
  const codeStart = findFirstUnescapedBacktick(content)
  if (codeStart === -1)
    return false

  // markdown-it already emitted matched spans as code_inline. Decoded literals
  // cannot close this opener or extend its delimiter run.
  const preview = open?.preview
  if (preview && (state.options.final || preview.startsWith('``')))
    return false

  let runLen = 1
  let codeEnd = -1
  if (!preview) {
    for (let k = codeStart + 1; k < content.length && content[k] === '`'; k++)
      runLen++
    codeEnd = findBacktickRun(content, runLen, codeStart + runLen)
  }
  // If no matching closing run is found within this token stream, treat as mid-state.
  if (codeEnd === -1) {
    // A final parse is authoritative: an unclosed backtick run is literal text.
    if (state.options?.final)
      return false
    // Mid-state handling: for single backtick, emit an inline_code node so
    // editors can style it while typing; for multi-backtick runs, keep it as
    // plain text to avoid over-eager code spans.
    if (runLen === 1) {
      // beforeText 可能包含 strong/emphasis，需要递归处理
      const beforeText = content.slice(0, codeStart)
      const codeContent = preview?.slice(1) ?? content.slice(codeStart + 1)
      if (beforeText) {
        const handled = handleEmphasisBeforeCode(state, beforeText, _token)
        if (!handled)
          state.pushText(beforeText, beforeText)
        else
          state.index--
      }
      state.pushParsed({ type: 'inline_code', code: codeContent, raw: String(codeContent) } as ParsedNode)
      state.index++
      return true
    }
    // For `` or longer mid-states, treat as text fallback (non-recursive)
    let merged = content
    for (let j = state.index + 1; j < state.tokens.length; j++)
      merged += String((state.tokens[j].content ?? '') + (state.tokens[j].markup ?? ''))
    state.index = state.tokens.length - 1
    state.pushText(merged, merged)
    state.index++
    return true
  }
  // Close the current text node and handle the text before the code span
  state.resetCurrentTextNode()
  const beforeText = content.slice(0, codeStart)
  const codeContent = content.slice(codeStart + runLen, codeEnd)
  const after = content.slice(codeEnd + runLen)
  if (beforeText) {
    // Try to parse emphasis/strong inside the pre-code fragment, without
    // advancing the outer token cursor permanently.
    const handled = handleEmphasisBeforeCode(state, beforeText, _token)
    if (!handled)
      state.pushText(beforeText, beforeText)
    else
      state.index--
  }
  state.pushParsed({
    type: 'inline_code',
    code: codeContent,
    raw: String(codeContent ?? ''),
  } as ParsedNode)
  if (after)
    return after
  state.index++
  return true
}

function commitTextNode(state: InlineParseState, content: string, token: MarkdownToken, preToken?: MarkdownToken, nextToken?: MarkdownToken, markerFlags = getInlineTextMarkerFlags(content)) {
  const textNode = parseTextToken({ ...token, content })
  if (isLiteralAsteriskText(state, content))
    markerFlags &= ~INLINE_TEXT_MARKER_ASTERISK
  if (state.currentTextNode) {
    // Merge with the previous text node. The mid-state marker strip only
    // applies to streaming tails; final parses must keep real trailing
    // characters (`(`, `*`, `\`) intact.
    state.currentTextNode.content += state.options?.final
      ? textNode.content
      : stripTrailingMidStateMarker(textNode.content, token, markerFlags)
    state.currentTextNode.raw += textNode.raw
    return
  }
  const maybeMath = preToken?.tag === 'br' && state.tokens[state.index - 2]?.content === '['
  if (!nextToken) {
    textNode.content = state.options?.final
      ? textNode.content
      : stripTrailingMidStateMarker(textNode.content, token, markerFlags)
  }
  state.currentTextNode = textNode
  state.currentTextNode.center = maybeMath
  state.result.push(state.currentTextNode)
}

export function handleTextToken(state: InlineParseState, token: MarkdownToken) {
  // Each continuation consumes an inline delimiter before returning a suffix.
  let remaining = handleTextTokenPart(state, token)
  while (remaining !== undefined) {
    const suffix = remaining
    remaining = handleTextTokenPart(state, { type: 'text', content: suffix, raw: suffix } as MarkdownToken)
  }
}

function handleTextTokenPart(state: InlineParseState, token: MarkdownToken): string | undefined {
  // 合并连续的 text 节点
  let rawContent = String(token.content ?? '')
  // markdown-it has resolved the escapes already. A backslash left here is text.
  let content = rawContent
  const markerFlags = getInlineTextMarkerFlags(content)
  // The task plugin accepts space and NBSP only. Keep the original token for
  // escape handling when the marker and its tab-separated label share a token.
  if ((markerFlags & INLINE_TEXT_MARKER_OPEN_BRACKET) !== 0
    && state.index === 0 && state.pPreToken?.type === 'list_item_open' && isCurrentStreamToken(state, token)
    && /^\[x\]\s/i.test(rawContent) && state.raw?.startsWith(rawContent.slice(0, 4))) {
    state.pushParsed({ type: 'checkbox_input', checked: true, raw: '[x]' })
    rawContent = rawContent.slice(3)
    content = content.slice(3)
  }
  // While streaming, a lone `<` at the end or a `1` that starts a line can still
  // turn into a tag or an ordered list. In a final parse they are real characters.
  const nextToken = state.tokens[state.index + 1]
  const isTypedTagStart = token.content === '<'
    && (!nextToken || nextToken.type === 'label_close' || nextToken.markup === 'linkify')
  if (state.options?.final !== true
    && (isTypedTagStart || (content === '1' && state.tokens[state.index - 1]?.tag === 'br'))) {
    state.index++
    return
  }
  // math 公式 $ 只出现一个并且在末尾，优化掉
  const dollarIndex = (markerFlags & INLINE_TEXT_MARKER_DOLLAR) !== 0
    ? content.indexOf('$')
    : -1
  if (state.options?.final !== true && dollarIndex !== -1 && dollarIndex === content.lastIndexOf('$') && content.endsWith('$'))
    content = content.slice(0, -1)

  // 处理 undefined 结尾的问题
  // It is only an artifact when the source does not contain the word.
  if (content.endsWith('undefined') && state.raw?.includes('undefined') === false) {
    content = content.slice(0, -9)
  }
  let trailingTextStart = state.result.length
  let trailingTextContent = ''
  for (let index = state.result.length - 1; index >= 0; index--) {
    const item = state.result[index]
    if (item.type !== 'text')
      break
    trailingTextStart = index
    trailingTextContent = String(item.content ?? '') + trailingTextContent
  }
  if (trailingTextStart < state.result.length) {
    // Some mid-state token streams resend the full trailing text chunk. Only
    // replace the existing text tail when the incoming token clearly starts
    // with that exact tail; otherwise keep the previous text nodes so later
    // inline parsing (for example an opening backtick) cannot accidentally
    // drop the already-rendered sibling text.
    if (content.startsWith(trailingTextContent)) {
      state.currentTextNode = null
      state.result.length = trailingTextStart
    }
    else {
      state.currentTextNode = state.result[state.result.length - 1] as TextNode
    }
  }
  // A text token made up exclusively of inline markers is a mid-state artifact
  // while streaming (the user is still typing `***`, `` ` `` or `$x$`), so the
  // streaming path keeps dropping it. A final parse is authoritative: the
  // trailing `*` of `**bold***`, a lone `$` or a stray backtick are real
  // characters and must stay visible, so they are only dropped when the parse
  // is not final.
  if (state.options?.final !== true
    && (((content === '`' || content === '|' || content === '$') && !hasEscapedMarkup(token, `\\${content}`))
      || (/^\*+$/.test(content)
        && !hasAsteriskMask(state, content)
        && !hasEscapedMarkup(token, '\\*')
        && !state.options.hasLiteralAsterisks
        && getDelimiterText(state.tokens[state.index], content) === content))) {
    state.index++
    return
  }
  if (!nextToken && state.options?.final !== true && (markerFlags & INLINE_TEXT_MARKER_OPEN_PAREN) !== 0 && /[^\]]\s*\(\s*$/.test(content))
    content = content.replace(/\(\s*$/, '')
  if (!content) {
    state.index++
    return
  }
  if ((markerFlags & (INLINE_TEXT_MARKER_OPEN_BRACKET | INLINE_TEXT_MARKER_BANG)) === (INLINE_TEXT_MARKER_OPEN_BRACKET | INLINE_TEXT_MARKER_BANG)
    && recoverOuterImageLinkFromRawText(state, content)) {
    return
  }
  if ((markerFlags & (INLINE_TEXT_MARKER_CLOSE_BRACKET | INLINE_TEXT_MARKER_OPEN_PAREN)) === (INLINE_TEXT_MARKER_CLOSE_BRACKET | INLINE_TEXT_MARKER_OPEN_PAREN)
    && recoverOuterImageLinkMidStateFromText(state, content)) {
    return
  }
  const hasInlineCandidates = (markerFlags & INLINE_CANDIDATE_MARKERS) !== 0
  if (!hasInlineCandidates) {
    commitTextNode(state, content, token, state.tokens[state.index - 1], nextToken, markerFlags)
    state.index++
    return
  }
  if ((markerFlags & INLINE_TEXT_MARKER_OPEN_BRACKET) !== 0 && handleCheckboxLike(state, content))
    return
  const preToken = state.tokens[state.index - 1]
  // Same for a lone bracket: it can only be an unfinished link while streaming.
  if (state.options?.final !== true
    && (((markerFlags & INLINE_TEXT_MARKER_OPEN_BRACKET) !== 0 && content === '[' && !nextToken?.markup?.includes('*') && !hasEscapedMarkup(token, '\\[') && getDelimiterText(token, content) === '[')
      || ((markerFlags & INLINE_TEXT_MARKER_CLOSE_BRACKET) !== 0 && content === ']' && !preToken?.markup?.includes('*') && !hasEscapedMarkup(token, '\\]')))) {
    state.index++
    return
  }
  // Use raw token content for inline-code fallback parsing so backslashes
  // inside code spans are preserved (e.g. `\\(...\\)`).
  if ((markerFlags & INLINE_TEXT_MARKER_BACKTICK) !== 0) {
    let handledCode = handleInlineCodeContent(state, rawContent, token)
    // Consume adjacent recovered code spans without rescanning the entire suffix for markers.
    while (typeof handledCode === 'string' && state.options.hasAsteriskMask && handledCode.includes('`')) {
      const suffix = handledCode
      handledCode = handleInlineCodeContent(state, suffix, { type: 'text', content: suffix, raw: suffix } as MarkdownToken)
      if (!handledCode)
        return suffix
    }
    if (handledCode)
      return typeof handledCode === 'string' ? handledCode : undefined
  }
  if ((markerFlags & (INLINE_TEXT_MARKER_BANG | INLINE_TEXT_MARKER_OPEN_BRACKET)) === (INLINE_TEXT_MARKER_BANG | INLINE_TEXT_MARKER_OPEN_BRACKET)
    && handleInlineImageContent(state, content)) {
    return
  }
  // Avoid synthesizing links from raw text only when the next token is
  // already a structured link_open. This prevents duplicates while still
  // allowing fallback for later tricky links in the same inline run.
  if ((markerFlags & INLINE_TEXT_MARKER_OPEN_BRACKET) !== 0
    && (state.tokens[state.index + 1]?.type !== 'link_open' || isMarkdownLinkBeforeLinkifiedUrl(state, content))
    && handleInlineLinkContent(state, content, token)) {
    return
  }
  const handled = handleEmphasis(state, content, token)
  if (handled)
    return typeof handled === 'string' ? handled : undefined

  // Emit remaining text token
  commitTextNode(state, content, token, preToken, nextToken, markerFlags)
  state.index++
}

function handleCheckboxLike(state: InlineParseState, content: string): boolean {
  // Detect checkbox-like syntax at the start of a list item e.g. [x] or [ ]
  if (!(content?.startsWith('[') && state.pPreToken?.type === 'list_item_open'))
    return false
  const _content = content.slice(1)
  const w = _content.match(/[^\s\]]/)
  if (w === null) {
    // `[` / `[ ]` without text: literal in a final parse, still typing otherwise.
    if (state.options?.final === true)
      return false
    state.index++
    return true
  }
  // Markers with a label in the same text token are handled above. What is
  // left is a `[x]` token that ends its line or is followed by whitespace, and `[x`
  // while it is being typed. Longer content is item text, e.g. `[X-ray] scan`.
  const nextToken = state.tokens[state.index + 1]
  const isTyping = !nextToken && state.options?.final !== true
  const isMarkerEnd = !nextToken
    || nextToken.tag === 'br'
    || (nextToken.type === 'text' && /^\s/.test(String(nextToken.content ?? '')))
  if (state.index === 0 && isMarkerEnd && (isTyping ? /^\[x\]?$/i : /^\[x\]$/i).test(content)) {
    state.pushParsed({
      type: 'checkbox_input',
      checked: true,
      raw: '[x]',
    } as ParsedNode)
    state.index++
    return true
  }
  return false
}
