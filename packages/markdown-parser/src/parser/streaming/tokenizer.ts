import type { MarkdownIt, Token } from '../../markdown-it-types'
import type { ParseOptions } from '../../types'
import type { ParseContext } from '../parse-context'
import type { ParserRuntime } from '../runtime'
import {
  getTolerantMathBlockBoundaryStreamKey,
  hasMarkstreamMathPlugin,
  mayContainTolerantMathBlockBoundaryOpener,
} from '../../plugins/math'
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

  if (!options.final)
    syncTolerantMathBoundaryStreamCache(runtime, source)
  const finalMathBoundary = options.final && hasMarkstreamMathPlugin(md)
    ? getTolerantMathBlockBoundaryStreamKey(source)
    : null
  if (finalMathBoundary)
    runtime.resetStreamOnly()
  const pendingMathBoundary = options.final
    ? finalMathBoundary?.startsWith('pending:')
    : shouldUseSyncParseForPendingTolerantMathBoundary(runtime)
  if (pendingMathBoundary) {
    runtime.topLevelStreamParseMode = 'sync'
    return md.parse(source, env)
  }

  const previousTokens = md.stream!.peek?.()
  const previousTailIndex = (previousTokens?.length ?? 0) - 1
  const hadTrailingRule = previousTokens?.[previousTailIndex]?.type === 'hr'
  const listBeforeRule = hadTrailingRule
    && previousTokens?.[previousTailIndex - 1]?.type === 'bullet_list_close'
    ? previousTokens[previousTailIndex - 1].markup
    : undefined

  runtime.markStreamParseStarted()
  const stream = md.stream! as ChunkTokenizer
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
  const append = !options.final && previousSource !== undefined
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

  if (!shouldCloneTopLevelStreamTokens(options))
    return tokens

  if (!timingCallbacks?.recordTokenCloneMs)
    return cloneMarkdownTokens(tokens, true)

  const startedAt = getParserNow()
  const cloned = cloneMarkdownTokens(tokens, true)
  timingCallbacks.recordTokenCloneMs(getParserNow() - startedAt)
  return cloned
}
