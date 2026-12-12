import type { MarkdownIt, Token } from '../../markdown-it-types'
import type { ParseOptions } from '../../types'
import type { ParseContext } from '../parse-context'
import type { ParserRuntime } from '../runtime'
import {
  getTolerantMathBlockBoundaryStreamKey,
  hasMarkstreamMathPlugin,
  mayContainTolerantMathBlockBoundaryOpener,
} from '../../plugins/math'
import { getCachedSourceLineOffsets } from '../runtime'
import { cloneMarkdownTokens } from '../token-clone'
import {
  shouldUseSyncParseForPendingTolerantMathBoundary,
  syncTolerantMathBoundaryStreamCache,
} from './boundary-state'

type ChunkTokenizer = NonNullable<MarkdownIt['stream']> & {
  append?: (chunk: string, env: Record<string, unknown>) => Token[]
  hasCache?: () => boolean
  lastUpdate?: () => { tokenStart: number, coreSourceStart: number | null }
}

interface TokenizerTimingCallbacks {
  recordTokenCloneMs?: (durationMs: number) => void
}

function getParserNow() {
  return typeof performance !== 'undefined'
    ? performance.now()
    : Date.now()
}

export function shouldUseTopLevelStreamParse(runtime: ParserRuntime, options: ParseContext) {
  const md = runtime.markdownIt
  const stream = md.stream
  const streamParse = options.streamParse ?? 'auto'
  return options.disableStreamParse !== true
    && (md as unknown as Record<string, unknown>).__markstreamHasCustomParserExtensions === false
    && (streamParse === true || (streamParse === 'auto' && options.final !== true))
    && stream?.enabled === true
    && typeof stream.parse === 'function'
}

function shouldResetTopLevelStreamCacheForFinalAutoParse(runtime: ParserRuntime, options: ParseContext) {
  const md = runtime.markdownIt
  const streamParse = options.streamParse ?? 'auto'
  const stream = md.stream

  return options.final === true
    && streamParse === 'auto'
    && options.disableStreamParse !== true
    && (md as unknown as Record<string, unknown>).__markstreamHasCustomParserExtensions === false
    && stream?.enabled === true
    && typeof stream.reset === 'function'
}

export function resetTopLevelTokenizerForFinalAutoParse(runtime: ParserRuntime, options: ParseContext) {
  if (!shouldResetTopLevelStreamCacheForFinalAutoParse(runtime, options))
    return false

  runtime.resetForFinalAutoParse()
  return true
}

function shouldCloneTopLevelStreamTokens(options: ParseOptions) {
  return typeof options.preTransformTokens === 'function'
    || typeof options.postTransformTokens === 'function'
}

function sameTokenizerTokenMap(left: Token | undefined, right: Token | undefined) {
  const leftMap = left?.map
  const rightMap = right?.map

  if (leftMap === rightMap)
    return true

  if (!Array.isArray(leftMap) || !Array.isArray(rightMap))
    return false

  return leftMap.length === rightMap.length
    && leftMap.every((value, index) => value === rightMap[index])
}

function isSameTokenShape(left: Token | undefined, right: Token | undefined) {
  return !!left
    && !!right
    && left.type === right.type
    && left.tag === right.tag
    && left.nesting === right.nesting
    && left.markup === right.markup
    && left.content === right.content
    && sameTokenizerTokenMap(left, right)
}

function isParagraphTokenTriplet(tokens: Token[], index: number) {
  return tokens[index]?.type === 'paragraph_open'
    && tokens[index + 1]?.type === 'inline'
    && tokens[index + 2]?.type === 'paragraph_close'
}

function hasAdjacentDuplicateParagraphTokenTriplet(tokens: Token[]) {
  for (let index = 0; index + 5 < tokens.length; index++) {
    if (
      isParagraphTokenTriplet(tokens, index)
      && isParagraphTokenTriplet(tokens, index + 3)
      && isSameTokenShape(tokens[index], tokens[index + 3])
      && isSameTokenShape(tokens[index + 1], tokens[index + 4])
      && isSameTokenShape(tokens[index + 2], tokens[index + 5])
    ) {
      return true
    }
  }

  return false
}

function shouldFallbackDuplicateTolerantMathStreamTokens(
  md: MarkdownIt,
  source: string,
  tokens: Token[],
) {
  return hasMarkstreamMathPlugin(md)
    && mayContainTolerantMathBlockBoundaryOpener(source)
    && hasAdjacentDuplicateParagraphTokenTriplet(tokens)
}

const BLANK_LINE_RE = /\n[ \t]*\r?\n/g

function detachSlicedString(str: string): string {
  if (str.length < 13)
    return str
  // Materialize an independent flat string so V8 SlicedStrings inside tokens,
  // AST nodes, and linkify caches never pin 60KB-1MB parent source buffers.
  const copy = str[0] + str.slice(1)
  copy.indexOf('\0')
  return copy
}

function shiftTokenMaps(tokens: Token[], lineOffset: number) {
  if (lineOffset === 0)
    return
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.map) {
      token.map[0] += lineOffset
      token.map[1] += lineOffset
    }
    if (token.children && token.children.length > 0)
      shiftTokenMaps(token.children, lineOffset)
  }
}

function isBlankLineBetween(source: string, start: number, end: number) {
  if (end <= start || end > source.length)
    return false
  for (let i = start; i < end; i++) {
    const code = source.charCodeAt(i)
    if (code !== 32 && code !== 9 && code !== 13 && code !== 10)
      return false
  }
  return source.charCodeAt(end - 1) === 10
}

const TASK_LIST_MARKER_RE = /\[[ x\u00A0]\][ \u00A0]/gi
const TASK_LIST_ITEM_PREFIX_RE = /(?<=(?:^|[ \t>])(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|[ \t]*(?:\r\n|[\r\n])[ \t>]+))\[/my

function updateIncrementalSyntaxFlags(runtime: ParserRuntime, source: string) {
  const prevCursor = runtime.tokenizerScanCursor
  let scanFrom = 0
  if (
    prevCursor !== undefined
    && prevCursor <= source.length
    && runtime.tokenizerSource !== undefined
    && runtime.tokenizerSource.length === prevCursor
    && runtime.sourceExtends(runtime.tokenizerSource, source)
  ) {
    scanFrom = Math.max(0, prevCursor - 3)
  }
  else {
    runtime.tokenizerHasFootnoteSyntax = false
    runtime.tokenizerHasRefDefSyntax = false
    runtime.tokenizerHasTaskListSyntax = false
  }

  if (!runtime.tokenizerHasFootnoteSyntax) {
    if (source.includes('[^', scanFrom) || source.includes('^[', scanFrom))
      runtime.tokenizerHasFootnoteSyntax = true
  }
  if (!runtime.tokenizerHasRefDefSyntax) {
    if (source.includes(']:', scanFrom))
      runtime.tokenizerHasRefDefSyntax = true
  }
  if (!runtime.tokenizerHasTaskListSyntax) {
    TASK_LIST_MARKER_RE.lastIndex = scanFrom
    // Check list context only at candidate markers, including a marker on the next list-item line.
    let marker: RegExpExecArray | null
    while ((marker = TASK_LIST_MARKER_RE.exec(source)) !== null) {
      TASK_LIST_ITEM_PREFIX_RE.lastIndex = marker.index
      if (TASK_LIST_ITEM_PREFIX_RE.test(source)) {
        runtime.tokenizerHasTaskListSyntax = true
        break
      }
    }
  }
  runtime.tokenizerScanCursor = source.length
}

function isOpenMathOrFenceContextActive(runtime: ParserRuntime) {
  const pendingCtx = runtime.pendingExplicitMathTail?.state.context
  if (pendingCtx && (pendingCtx.inDollarMath || pendingCtx.inMath || pendingCtx.inFence))
    return true
  const tolerantCtx = runtime.tolerantMathBoundary?.explicitBracketMath.context
  if (tolerantCtx && (tolerantCtx.inDollarMath || tolerantCtx.inMath || tolerantCtx.inFence))
    return true
  return false
}

function isOpenMathTailActive(runtime: ParserRuntime) {
  const pendingCtx = runtime.pendingExplicitMathTail?.state.context
  if (pendingCtx && (pendingCtx.inDollarMath || pendingCtx.inMath))
    return true
  const tolerantCtx = runtime.tolerantMathBoundary?.explicitBracketMath.context
  if (tolerantCtx && (tolerantCtx.inDollarMath || tolerantCtx.inMath))
    return true
  return false
}

function isSafeSettledBlockTerminator(openToken: Token, closeToken: Token) {
  const closeType = closeToken.type
  if (
    closeType === 'heading_close'
    || closeType === 'paragraph_close'
    || closeType === 'table_close'
    || closeType === 'blockquote_close'
    || closeType === 'hr'
  ) {
    return true
  }
  if (closeType === 'fence')
    return closeToken.meta?.unclosed !== true
  if (closeType === 'math_block')
    return (closeToken as unknown as { loading?: boolean }).loading !== true
  if (closeType.startsWith('container_') && closeType.endsWith('_close'))
    return true
  if (closeType === 'vmr_container_close')
    return openToken.meta?.unclosed !== true
  return false
}

interface TopLevelBlockSpan {
  openIdx: number
  closeIdx: number
  openToken: Token
  closeToken: Token
}

function collectTopLevelBlocksFrom(tokens: Token[], startIdx: number): TopLevelBlockSpan[] | null {
  const blocks: TopLevelBlockSpan[] = []
  let i = startIdx
  while (i < tokens.length) {
    const openToken = tokens[i]
    if (!openToken || openToken.level !== 0)
      return null
    if (openToken.nesting === 0) {
      blocks.push({ openIdx: i, closeIdx: i, openToken, closeToken: openToken })
      i++
      continue
    }
    if (openToken.nesting !== 1)
      return null
    let j = i + 1
    while (j < tokens.length && tokens[j].level !== 0)
      j++
    if (j >= tokens.length || tokens[j].nesting !== -1)
      return null
    blocks.push({ openIdx: i, closeIdx: j, openToken, closeToken: tokens[j] })
    i = j + 1
  }
  return blocks
}

function parseSliceWithShiftedMaps(
  runtime: ParserRuntime,
  md: MarkdownIt,
  tailSource: string,
  cutLine: number,
  env: Record<string, unknown>,
  stableReferences: Record<string, unknown> | undefined,
): Token[] | null {
  const tailEnv: Record<string, unknown> = { ...env }
  delete tailEnv.references
  delete tailEnv.footnotes
  if (stableReferences !== undefined)
    tailEnv.__markstreamStableReferences = stableReferences

  runtime.inSliceTokenize = true
  let tailTokens: Token[]
  try {
    tailTokens = md.parse(tailSource, tailEnv)
  }
  finally {
    runtime.inSliceTokenize = false
  }

  if (tailEnv.footnotes !== undefined)
    return null
  if (tailEnv.references !== undefined && tailEnv.references !== stableReferences)
    return null

  shiftTokenMaps(tailTokens, cutLine)
  return tailTokens
}

function updateSettledBlockPrefixCheckpoint(
  runtime: ParserRuntime,
  source: string,
  tokens: Token[],
  env: Record<string, unknown>,
  options: ParseContext,
) {
  if (
    options.final
    || options.isFragment
    || runtime.chunkUpdate
    || runtime.tokenizerHasFootnoteSyntax
    || env.footnotes !== undefined
    || isOpenMathOrFenceContextActive(runtime)
  ) {
    return
  }

  const existing = runtime.settledBlockPrefix
  const scanStart = existing && existing.cutTokenCount <= tokens.length
    && existing.assembledTokens.length >= existing.cutTokenCount
    && (existing.assembledTokens === tokens || (
      existing.cutTokenCount > 0
      && tokens[existing.cutTokenCount - 1] === existing.assembledTokens[existing.cutTokenCount - 1]
    ))
    ? existing.cutTokenCount
    : 0

  if (tokens.length - scanStart < 6)
    return

  const blocks = collectTopLevelBlocksFrom(tokens, scanStart)
  if (!blocks || blocks.length < 3)
    return

  const lineOffsets = getCachedSourceLineOffsets(runtime, source)
  for (let b = blocks.length - 3; b >= 0; b--) {
    const candidate = blocks[b]
    const nextBlock = blocks[b + 1]
    if (!isSafeSettledBlockTerminator(candidate.openToken, candidate.closeToken))
      continue

    const nextMap = nextBlock.openToken.map
    const prevMap = candidate.openToken.map
    if (!Array.isArray(nextMap) || !Array.isArray(prevMap))
      continue
    const cutLine = nextMap[0]
    if (cutLine <= 0 || cutLine >= lineOffsets.length || prevMap[1] > cutLine)
      continue

    const prevLineStart = lineOffsets[cutLine - 1]
    const cutCharOffset = lineOffsets[cutLine]
    if (cutCharOffset <= 0 || cutCharOffset >= source.length)
      continue
    if (!isBlankLineBetween(source, prevLineStart, cutCharOffset))
      continue

    // If reference definitions exist, only cut past the reference boundary.
    if (runtime.tokenizerHasRefDefSyntax) {
      const refBoundary = runtime.tokenizerReferenceBoundary
      if (refBoundary === undefined || cutCharOffset < refBoundary)
        continue
      if (source.includes(']:', Math.max(0, cutCharOffset - 1)))
        continue
    }

    const newCutTokenCount = candidate.closeIdx + 1
    if (existing && scanStart === existing.cutTokenCount && newCutTokenCount <= existing.cutTokenCount)
      return

    let assembledTokens: Token[]
    if (existing && scanStart === existing.cutTokenCount) {
      assembledTokens = existing.assembledTokens
      if (assembledTokens !== tokens) {
        assembledTokens.length = existing.cutTokenCount
        for (let t = existing.cutTokenCount; t < newCutTokenCount; t++)
          assembledTokens.push(tokens[t])
      }
    }
    else {
      assembledTokens = tokens.slice(0, newCutTokenCount)
    }

    runtime.settledBlockPrefix = {
      source,
      cutCharOffset,
      cutLine,
      cutTokenCount: newCutTokenCount,
      assembledTokens,
      prefixReferences: env.references as Record<string, unknown> | undefined,
    }
    return
  }
}

function tryTokenizeWithSettledBlockPrefix(
  runtime: ParserRuntime,
  source: string,
  env: Record<string, unknown>,
  options: ParseContext,
): Token[] | null {
  const checkpoint = runtime.settledBlockPrefix
  if (
    !checkpoint
    || options.final
    || options.isFragment
    || runtime.chunkUpdate
    || runtime.tokenizerHasFootnoteSyntax
  ) {
    return null
  }

  if (source.length < checkpoint.cutCharOffset) {
    runtime.settledBlockPrefix = undefined
    return null
  }

  const extendsCheckpoint = source === checkpoint.source
    || (source.length >= checkpoint.source.length && runtime.sourceExtends(checkpoint.source, source))
    || (source.length >= checkpoint.cutCharOffset && source.slice(0, checkpoint.cutCharOffset) === checkpoint.source.slice(0, checkpoint.cutCharOffset))
  if (!extendsCheckpoint) {
    runtime.settledBlockPrefix = undefined
    return null
  }

  if (source.includes(']:', Math.max(0, checkpoint.cutCharOffset - 1))) {
    runtime.settledBlockPrefix = undefined
    return null
  }

  const md = runtime.markdownIt
  const tailSource = detachSlicedString(source.slice(checkpoint.cutCharOffset))
  const tailTokens = parseSliceWithShiftedMaps(
    runtime,
    md,
    tailSource,
    checkpoint.cutLine,
    env,
    checkpoint.prefixReferences,
  )
  if (!tailTokens) {
    runtime.settledBlockPrefix = undefined
    return null
  }

  const assembled = checkpoint.assembledTokens
  assembled.length = checkpoint.cutTokenCount
  for (let i = 0; i < tailTokens.length; i++)
    assembled.push(tailTokens[i])

  if (checkpoint.prefixReferences !== undefined)
    env.references = checkpoint.prefixReferences

  checkpoint.source = source
  runtime.streamTokenizerSynced = false
  runtime.lastTokenizerTokenStart = checkpoint.cutTokenCount
  runtime.tokenizerSource = source
  runtime.topLevelStreamParseMode = 'tail'

  updateSettledBlockPrefixCheckpoint(runtime, source, assembled, env, options)
  updateGrowingListPrefixCheckpoint(runtime, source, assembled, env, options)
  return assembled
}

function cloneListOpenTokenWithEndLine(token: Token, endLine: number): Token {
  const cloned = Object.assign(Object.create(Object.getPrototypeOf(token)), token) as Token
  const origStart = Array.isArray(token.map) ? token.map[0] : 0
  cloned.map = [origStart, endLine]
  return cloned
}

function updateGrowingListPrefixCheckpoint(
  runtime: ParserRuntime,
  source: string,
  tokens: Token[],
  env: Record<string, unknown>,
  options: ParseContext,
) {
  if (
    options.final
    || options.isFragment
    || runtime.chunkUpdate
    || options.preTransformTokens
    || options.postTransformTokens
    || runtime.tokenizerHasFootnoteSyntax
    || env.footnotes !== undefined
    || isOpenMathOrFenceContextActive(runtime)
    || tokens.length < 10
  ) {
    return
  }

  const lastToken = tokens[tokens.length - 1]
  if (!lastToken || lastToken.level !== 0 || (lastToken.type !== 'bullet_list_close' && lastToken.type !== 'ordered_list_close')) {
    runtime.growingListPrefix = undefined
    return
  }

  const expectedOpenType = lastToken.type === 'bullet_list_close' ? 'bullet_list_open' : 'ordered_list_open'
  const existing = runtime.growingListPrefix
  let listOpenTokenIndex = -1
  if (
    existing
    && existing.assembledTokens === tokens
    && tokens[existing.listOpenTokenIndex]?.type === expectedOpenType
    && tokens[existing.listOpenTokenIndex]?.level === 0
  ) {
    listOpenTokenIndex = existing.listOpenTokenIndex
  }
  else {
    for (let i = tokens.length - 2; i >= 0; i--) {
      if (tokens[i].level === 0) {
        if (tokens[i].type === expectedOpenType && tokens[i].nesting === 1)
          listOpenTokenIndex = i
        break
      }
    }
  }
  if (listOpenTokenIndex === -1) {
    runtime.growingListPrefix = undefined
    return
  }

  const scanFrom = existing && existing.assembledTokens === tokens && existing.listOpenTokenIndex === listOpenTokenIndex
    ? existing.cutTokenIndex
    : listOpenTokenIndex + 1

  const tailItemOpenIndices: number[] = []
  for (let i = scanFrom; i < tokens.length - 1; i++) {
    const t = tokens[i]
    if (t.level === 1 && t.type === 'list_item_open')
      tailItemOpenIndices.push(i)
  }

  if (tailItemOpenIndices.length < 4)
    return

  const newCutTokenIndex = tailItemOpenIndices[tailItemOpenIndices.length - 2]
  const prevItemTokenIndex = tailItemOpenIndices[tailItemOpenIndices.length - 3]
  const listOpenToken = existing && existing.assembledTokens === tokens && existing.listOpenTokenIndex === listOpenTokenIndex
    ? existing.listOpenToken
    : tokens[listOpenTokenIndex]
  const cutItemToken = tokens[newCutTokenIndex]
  const prevItemToken = tokens[prevItemTokenIndex]
  if (
    !Array.isArray(cutItemToken.map)
    || !Array.isArray(prevItemToken.map)
    || !Array.isArray(listOpenToken.map)
  ) {
    return
  }

  const cutLine = cutItemToken.map[0]
  const lineOffsets = getCachedSourceLineOffsets(runtime, source)
  if (cutLine <= listOpenToken.map[0] || cutLine >= lineOffsets.length || prevItemToken.map[1] > cutLine)
    return

  const cutCharOffset = lineOffsets[cutLine]
  if (cutCharOffset <= 0 || cutCharOffset >= source.length)
    return

  if (runtime.tokenizerHasRefDefSyntax) {
    const refBoundary = runtime.tokenizerReferenceBoundary
    if (refBoundary === undefined || cutCharOffset < refBoundary)
      return
    if (source.includes(']:', Math.max(0, cutCharOffset - 1)))
      return
  }

  const assembledTokens = existing && existing.assembledTokens === tokens
    ? existing.assembledTokens
    : tokens.slice()

  runtime.growingListPrefix = {
    source,
    listOpenTokenIndex,
    listOpenToken,
    cutTokenIndex: newCutTokenIndex,
    cutCharOffset,
    cutLine,
    assembledTokens,
    prefixReferences: env.references as Record<string, unknown> | undefined,
  }
}

function tryTokenizeWithGrowingListPrefix(
  runtime: ParserRuntime,
  source: string,
  env: Record<string, unknown>,
  options: ParseContext,
): Token[] | null {
  const growing = runtime.growingListPrefix
  if (
    !growing
    || options.final
    || options.isFragment
    || runtime.chunkUpdate
    || options.preTransformTokens
    || options.postTransformTokens
    || runtime.tokenizerHasFootnoteSyntax
    || isOpenMathTailActive(runtime)
  ) {
    return null
  }

  if (source === growing.source) {
    if (growing.prefixReferences !== undefined)
      env.references = growing.prefixReferences
    runtime.streamTokenizerSynced = false
    runtime.lastTokenizerTokenStart = growing.listOpenTokenIndex
    runtime.tokenizerSource = source
    runtime.topLevelStreamParseMode = 'tail'
    return growing.assembledTokens
  }

  if (source.length < growing.source.length || !runtime.sourceExtends(growing.source, source)) {
    runtime.growingListPrefix = undefined
    return null
  }

  if (source.includes(']:', Math.max(0, growing.cutCharOffset - 1))) {
    runtime.growingListPrefix = undefined
    return null
  }

  const md = runtime.markdownIt
  const tailSource = detachSlicedString(source.slice(growing.cutCharOffset))
  const tailTokens = parseSliceWithShiftedMaps(
    runtime,
    md,
    tailSource,
    growing.cutLine,
    env,
    growing.prefixReferences,
  )
  if (
    !tailTokens
    || tailTokens.length < 3
    || tailTokens[0].type !== growing.listOpenToken.type
    || tailTokens[0].markup !== growing.listOpenToken.markup
    || !Array.isArray(tailTokens[0].map)
    || tailTokens[0].map[0] !== growing.cutLine
    || tailTokens[1].type !== 'list_item_open'
    || tailTokens[1].level !== 1
  ) {
    runtime.growingListPrefix = undefined
    return null
  }

  const assembled = growing.assembledTokens
  assembled[growing.listOpenTokenIndex] = cloneListOpenTokenWithEndLine(
    growing.listOpenToken,
    tailTokens[0].map[1],
  )
  assembled.length = growing.cutTokenIndex
  for (let i = 1; i < tailTokens.length; i++)
    assembled.push(tailTokens[i])

  if (growing.prefixReferences !== undefined)
    env.references = growing.prefixReferences

  growing.source = source
  runtime.streamTokenizerSynced = false
  runtime.lastTokenizerTokenStart = growing.listOpenTokenIndex
  runtime.tokenizerSource = source
  runtime.topLevelStreamParseMode = 'tail'

  const expectedCloseType = growing.listOpenToken.type === 'bullet_list_open' ? 'bullet_list_close' : 'ordered_list_close'
  const lastToken = assembled[assembled.length - 1]
  if (lastToken?.type !== expectedCloseType || lastToken.level !== 0) {
    // The list closed and new top-level blocks started after it.
    runtime.growingListPrefix = undefined
    updateSettledBlockPrefixCheckpoint(runtime, source, assembled, env, options)
  }
  else {
    updateGrowingListPrefixCheckpoint(runtime, source, assembled, env, options)
  }

  return assembled
}

function finalizeReturnedTokens(
  tokens: Token[],
  options: ParseOptions,
  timingCallbacks?: TokenizerTimingCallbacks,
) {
  if (!shouldCloneTopLevelStreamTokens(options))
    return tokens

  if (!timingCallbacks?.recordTokenCloneMs)
    return cloneMarkdownTokens(tokens, true)

  const startedAt = getParserNow()
  const cloned = cloneMarkdownTokens(tokens, true)
  timingCallbacks.recordTokenCloneMs(getParserNow() - startedAt)
  return cloned
}

export function getTopLevelStreamParseMode(runtime: ParserRuntime) {
  return runtime.topLevelStreamParseMode
}

export function parseTopLevelTokens(
  runtime: ParserRuntime,
  source: string,
  env: Record<string, unknown>,
  options: ParseContext,
  timingCallbacks?: TokenizerTimingCallbacks,
) {
  const md = runtime.markdownIt
  if (options.customHtmlTags?.length)
    env.__markstreamCustomHtmlTags = options.customHtmlTags

  if (!shouldUseTopLevelStreamParse(runtime, options)) {
    if (!options.isFragment)
      runtime.topLevelStreamParseMode = 'sync'
    return md.parse(source, env)
  }

  if (!options.final) {
    syncTolerantMathBoundaryStreamCache(runtime, source)
    updateIncrementalSyntaxFlags(runtime, source)
  }
  // The task-list core rule assigns sequential labels within the token array it receives.
  const canTokenizeSlices = !runtime.tokenizerHasTaskListSyntax
  const finalMathBoundary = options.final && hasMarkstreamMathPlugin(md)
    ? getTolerantMathBlockBoundaryStreamKey(source)
    : null
  if (finalMathBoundary)
    runtime.resetStreamOnly()
  const pendingMathBoundary = options.final
    ? finalMathBoundary?.startsWith('pending:')
    : shouldUseSyncParseForPendingTolerantMathBoundary(runtime)
  if (pendingMathBoundary) {
    const sliced = canTokenizeSlices && tryTokenizeWithSettledBlockPrefix(runtime, source, env, options)
    if (sliced)
      return finalizeReturnedTokens(sliced, options, timingCallbacks)
    runtime.topLevelStreamParseMode = 'sync'
    return md.parse(source, env)
  }

  // Growing-list O(delta) prefix slicing for nested & ordered lists
  if (!options.final && canTokenizeSlices && runtime.growingListPrefix) {
    const listSliced = tryTokenizeWithGrowingListPrefix(runtime, source, env, options)
    if (listSliced)
      return finalizeReturnedTokens(listSliced, options, timingCallbacks)
  }

  const stream = md.stream! as ChunkTokenizer

  // Settled-block prefix window when an open math tail is active or when
  // md.stream is unsynced/reset so we never do full 80KB reparses.
  if (
    !options.final
    && canTokenizeSlices
    && runtime.settledBlockPrefix
    && (isOpenMathTailActive(runtime) || !runtime.streamTokenizerSynced || !stream.hasCache?.())
  ) {
    const sliced = tryTokenizeWithSettledBlockPrefix(runtime, source, env, options)
    if (sliced)
      return finalizeReturnedTokens(sliced, options, timingCallbacks)
  }

  const previousTokens = md.stream!.peek?.()
  const previousTailIndex = (previousTokens?.length ?? 0) - 1
  const hadTrailingRule = previousTokens?.[previousTailIndex]?.type === 'hr'
  const listBeforeRule = hadTrailingRule
    && previousTokens?.[previousTailIndex - 1]?.type === 'bullet_list_close'
    ? previousTokens[previousTailIndex - 1].markup
    : undefined

  runtime.markStreamParseStarted()
  const modeKey = env.__markstreamFinal === true ? 'final' : 'streaming'
  let stableEnv = runtime.streamParseEnvs.get(modeKey)
  if (!stableEnv) {
    stableEnv = {}
    runtime.streamParseEnvs.set(modeKey, stableEnv)
  }
  const previousReferences = stableEnv.references
  for (const key of Object.keys(stableEnv)) {
    if (!Object.prototype.hasOwnProperty.call(env, key))
      delete stableEnv[key]
  }
  Object.assign(stableEnv, env)
  const update = runtime.chunkUpdate
  if (update)
    stableEnv.__mdtsReuseStableBlocks = true
  const previousSource = runtime.tokenizerSource
  const referenceBoundary = runtime.tokenizerReferenceBoundary
  const stableReferences = previousReferences !== undefined
    && previousSource !== undefined && source.length > previousSource.length
    && referenceBoundary !== undefined
    && runtime.sourceExtends(previousSource, source)
    && !source.includes(']:', previousSource.length - 1)
    ? previousReferences
    : undefined
  if (stableReferences !== undefined)
    stableEnv.__markstreamStableReferences = stableReferences
  const append = !options.final && canTokenizeSlices && runtime.streamTokenizerSynced
    && previousSource !== undefined
    && source.length > previousSource.length && stream.append && stream.hasCache?.()
    && runtime.sourceExtends(previousSource, source)
    ? runtime.getSafeChunk(previousSource, source) ?? source.slice(previousSource.length)
    : undefined
  if (append !== undefined) {
    stableEnv.__mdtsReuseFlatListTail = true
    stableEnv.__mdtsReuseListInline = true
  }
  let tokens: Token[]
  try {
    tokens = append === undefined
      ? stream.parse!(source, stableEnv)
      : stream.append!(append, stableEnv)
  }
  finally {
    if (update)
      delete stableEnv.__mdtsReuseStableBlocks
    if (append !== undefined) {
      delete stableEnv.__mdtsReuseFlatListTail
      delete stableEnv.__mdtsReuseListInline
    }
    if (stableReferences !== undefined)
      delete stableEnv.__markstreamStableReferences
  }
  const range = stream.lastUpdate?.()
  runtime.lastTokenizerTokenStart = range?.tokenStart
  if (update) {
    update.tokenStart = range?.tokenStart ?? 0
    update.coreSourceStart = range ? range.coreSourceStart : 0
    update.appended = append !== undefined
  }
  // An unfinished rule can become paragraph text or a continuation of the preceding list.
  // Reparse its preceding boundary as well instead of keeping that block prematurely closed.
  const replacement = tokens[previousTailIndex]
  const continuedBlock = hadTrailingRule && (replacement?.type === 'paragraph_open'
    || (listBeforeRule !== undefined && replacement?.type === 'bullet_list_open' && replacement.markup === listBeforeRule))
  const stats = stream.stats?.() as { lastMode?: string } | undefined
  const mode = stats?.lastMode ?? 'stream'
  const partial = mode === 'tail' || mode === 'append'
  const usedStableReferences = stableReferences !== undefined && stableEnv.references === stableReferences
  const afterReferenceBoundary = referenceBoundary !== undefined && (range?.coreSourceStart ?? 0) >= referenceBoundary
  // Reuse the table only when the tokenizer left the definition prefix intact.
  const referencesNeedFullParse = partial
    ? (previousReferences !== undefined || stableEnv.references !== undefined)
    && !(usedStableReferences && afterReferenceBoundary)
    : mode !== 'cache' && usedStableReferences
  if (continuedBlock || referencesNeedFullParse || (
    (options.isFragment || !runtime.safeMarkdown?.noMathBoundaryOpener)
    && shouldFallbackDuplicateTolerantMathStreamTokens(md, source, tokens)
  )) {
    runtime.resetStreamOnly()
    if (update) {
      update.tokenStart = 0
      update.coreSourceStart = 0
    }
    runtime.topLevelStreamParseMode = 'sync'
    return md.parse(source, env)
  }

  if (mode === 'cache' && previousReferences !== undefined)
    stableEnv.references = previousReferences
  if (stableEnv.references !== undefined)
    env.references = stableEnv.references

  runtime.tokenizerSource = source
  runtime.streamTokenizerSynced = true
  if (env.references === undefined) {
    runtime.tokenizerReferenceBoundary = undefined
  }
  else if (mode !== 'cache' && stableReferences === undefined) {
    const lastMarker = source.lastIndexOf(']:')
    // A reference's destination or title can span lines, but cannot cross a blank line.
    BLANK_LINE_RE.lastIndex = lastMarker + 2
    runtime.tokenizerReferenceBoundary = lastMarker >= 0 && BLANK_LINE_RE.test(source)
      ? BLANK_LINE_RE.lastIndex
      : undefined
  }
  runtime.topLevelStreamParseMode = mode

  if (!options.final && canTokenizeSlices) {
    updateSettledBlockPrefixCheckpoint(runtime, source, tokens, env, options)
    updateGrowingListPrefixCheckpoint(runtime, source, tokens, env, options)
  }

  return finalizeReturnedTokens(tokens, options, timingCallbacks)
}
