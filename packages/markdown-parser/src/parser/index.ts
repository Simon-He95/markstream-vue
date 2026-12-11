import type { MarkdownIt } from '../markdown-it-types'
import type { MarkdownToken, ParsedNode, ParseOptions } from '../types'
import type { DetailsBlockBoundaryRecord, HtmlStructureContext } from './html/structure'
import type { ParseContext } from './parse-context'
import { parseStandaloneHtmlDocument } from './html/source-scanner'
import {
  combineStructuredDetailsHtmlBlocks,
  hasTopLevelHtmlBlock,
  mergeSplitTopLevelHtmlBlocks,
  structureGenericHtmlBlockChildren,
} from './html/structure'
import { parseInlineTokens } from './inline-parsers'
import { createSourceMapFromOffsets } from './node-source-map'
import { applyPostTransformNodes, finalizeHtmlBlockLoading } from './nodes/finalize-nodes'
import { getInternalNodeSourceRange, processTokensWithContext } from './nodes/token-to-nodes'
import { createParseContext, ensureParseContext } from './parse-context'
import { processTopLevelTokensWithReuse, reuseFinalizedStreamNodes } from './reuse/structured-node-reuse'
import { computeSourceLineOffsets, getCachedSourceLineOffsets, getParserRuntime } from './runtime'
import { createSourceLineMapper } from './source-line-mapper'
import { getSafeMarkdown } from './streaming/safe-markdown'
import {
  parseTopLevelTokens,
  resetTopLevelTokenizerForFinalAutoParse,
  shouldUseTopLevelStreamParse,
} from './streaming/tokenizer'

type ParseTimingMetrics = NonNullable<ParseOptions['parserMetrics']>

function getParserNow() {
  return typeof performance !== 'undefined'
    ? performance.now()
    : Date.now()
}

function addTiming(metrics: ParseTimingMetrics | undefined, key: keyof ParseTimingMetrics, value: number) {
  if (!metrics)
    return

  metrics[key] = (metrics[key] ?? 0) + value
}

function getParseTiming(options: ParseOptions) {
  return options.parserMetrics
}

function finishTimedParse<T extends ParsedNode[]>(result: T, timing: ParseTimingMetrics | undefined, startedAt: number) {
  if (timing)
    addTiming(timing, 'parseMarkdownToStructureTotalMs', getParserNow() - startedAt)

  return result
}

function finishParsedNodes<T extends ParsedNode[]>(
  result: T,
  options: ParseOptions,
  timing: ParseTimingMetrics | undefined,
  startedAt: number,
) {
  return finishTimedParse(applyPostTransformNodes(result, options), timing, startedAt)
}

export function processTokens(tokens: MarkdownToken[], options?: ParseOptions): ParsedNode[] {
  return processTokensWithContext(tokens, ensureParseContext(options), parseInlineTokens)
}

function processTokensWithTiming(tokens: MarkdownToken[], options: ParseContext, timing: ParseTimingMetrics | undefined) {
  if (!timing)
    return processTokensWithContext(tokens, options, parseInlineTokens)

  addTiming(timing, 'processTokensInputTokens', tokens.length)
  const startedAt = getParserNow()
  const result = processTokensWithContext(tokens, options, parseInlineTokens)
  addTiming(timing, 'processTokensMs', getParserNow() - startedAt)
  return result
}

function resolveValidateLink(md: MarkdownIt, options: ParseOptions) {
  const mdAny = md as {
    options?: { validateLink?: (url: string) => boolean }
    validateLink?: (url: string) => boolean
    __markstreamOriginalValidateLink?: (url: string) => boolean
  }
  const directValidateLink = typeof mdAny.validateLink === 'function'
    && mdAny.__markstreamOriginalValidateLink
    && mdAny.validateLink !== mdAny.__markstreamOriginalValidateLink
    ? mdAny.validateLink
    : undefined
  return options.validateLink
    ?? directValidateLink
    ?? mdAny.options?.validateLink
    ?? (typeof mdAny.validateLink === 'function' ? mdAny.validateLink : undefined)
}

function parseMarkdownWithContext(markdown: string, inputContext: ParseContext): ParsedNode[] {
  const runtime = inputContext.runtime!
  const md = inputContext.markdownIt!
  const options: ParseContext = {
    ...inputContext,
    customHtmlBlockCursor: 0,
    sourceLineOffsets: undefined,
  }
  const timing = getParseTiming(options)
  const tokenizerTiming = timing
    ? { recordTokenCloneMs: (durationMs: number) => addTiming(timing, 'tokenCloneMs', durationMs) }
    : undefined
  const parseStartedAt = timing ? getParserNow() : 0
  const isFinal = !!options.final
  // Ensure markdown is a string — guard against null/undefined inputs from callers
  // todo: 下面的特殊 math 其实应该更精确匹配到() 或者 $ $ 或者 \[ \] 内部的内容
  const sourceMarkdown = (markdown ?? '').toString()
  if (!options.isFragment)
    resetTopLevelTokenizerForFinalAutoParse(runtime, options)

  const safeMarkdown = getSafeMarkdown(runtime, sourceMarkdown, isFinal, options)

  if (timing)
    addTiming(timing, 'safeMarkdownMs', getParserNow() - parseStartedAt)

  const standaloneHtmlDocument = !options.isFragment && runtime.safeMarkdown?.cannotBeStandaloneHtml
    ? null
    : parseStandaloneHtmlDocument(safeMarkdown)
  if (standaloneHtmlDocument) {
    if (runtime.chunkUpdate && !options.isFragment)
      runtime.structuredStream = undefined
    if (options.includeSourceMap) {
      const sourceMapOptions: ParseContext = {
        ...options,
        sourceLineMapper: createSourceLineMapper(sourceMarkdown, safeMarkdown),
      }
      standaloneHtmlDocument[0].sourceMap = createSourceMapFromOffsets(safeMarkdown, 0, safeMarkdown.length, sourceMapOptions)
    }

    // Keep pre/post hooks observable for callers that rely on them for
    // instrumentation, but preserve the full-document html_block shape.
    const preHook = options.preTransformTokens
    const postHook = options.postTransformTokens
    if (shouldUseTopLevelStreamParse(runtime, options) || typeof preHook === 'function' || typeof postHook === 'function') {
      const rawTokens = parseTopLevelTokens(runtime, safeMarkdown, { __markstreamFinal: isFinal }, options, tokenizerTiming) as unknown as MarkdownToken[]
      const hookedTokens = typeof preHook === 'function' ? (preHook(rawTokens) || rawTokens) : rawTokens
      if (typeof postHook === 'function')
        postHook(hookedTokens)
    }
    return finishParsedNodes(standaloneHtmlDocument, options, timing, parseStartedAt)
  }

  // Get tokens from markdown-it
  const tokenizeStartedAt = timing ? getParserNow() : 0
  const tokenEnv: Record<string, unknown> = { __markstreamFinal: isFinal }
  if (options.isFragment && options.referenceDefinitions)
    tokenEnv.__markstreamOuterReferences = options.referenceDefinitions
  const tokens = parseTopLevelTokens(runtime, safeMarkdown, tokenEnv, options, tokenizerTiming)
  if (timing)
    addTiming(timing, 'tokenizeMs', getParserNow() - tokenizeStartedAt)
  // Defensive: ensure tokens is an array
  if (!tokens || !Array.isArray(tokens))
    return finishParsedNodes([], options, timing, parseStartedAt)
  // Allow consumers to transform tokens before processing
  const pre = options.preTransformTokens
  const post = options.postTransformTokens
  let transformedTokens = tokens as unknown as MarkdownToken[]
  if (pre && typeof pre === 'function') {
    transformedTokens = pre(transformedTokens) || transformedTokens
  }

  // Process the tokens into our structured format.
  // Note: markdown-it's `html_block` token.content can be normalized in ways
  // that drop some original lines. Keep the original source around so block
  // parsers can reconstruct raw slices using token.map when needed.
  const internalOptions: ParseContext = {
    ...options,
    sourceLineMapper: options.includeSourceMap === true
      ? createSourceLineMapper(sourceMarkdown, safeMarkdown)
      : undefined,
    sourceMarkdown: safeMarkdown,
    // Line-start offsets are a pure function of the source; cache them on the
    // runtime and extend incrementally across streaming appends so the
    // per-commit O(document) newline scan only touches the appended tail.
    // Fragment parses are not prefixes of the document, so they must not evict
    // that cache: a fragment gets its own offsets without touching the runtime.
    sourceLineOffsets: options.isFragment
      ? computeSourceLineOffsets(safeMarkdown)
      : getCachedSourceLineOffsets(runtime, safeMarkdown),
    customHtmlBlockCursor: 0,
    referenceDefinitions: (tokenEnv.references as Record<string, unknown> | undefined) ?? options.referenceDefinitions,
  }
  let result = processTopLevelTokensWithReuse(runtime, safeMarkdown, transformedTokens, internalOptions, {
    processTokens: (nextTokens, nextOptions) => processTokensWithTiming(nextTokens, nextOptions, timing),
    recordReusedTopLevelNodes: count => addTiming(timing, 'processTokensReusedTopLevelNodes', count),
  })

  // Backwards compatible token-level post hook: if provided and returns
  // a modified token array, re-process tokens and override node-level result.
  if (post && typeof post === 'function') {
    const postResult = post(transformedTokens)
    if (Array.isArray(postResult)) {
      // Backwards compatibility: if the hook returns an array of tokens
      // (they have a `type` string property), re-process them into nodes.
      const first = (postResult as unknown[])[0] as unknown
      const firstType = (first as Record<string, unknown>)?.type
      if (first && typeof firstType === 'string') {
        const postProcessOptions: ParseContext = {
          ...internalOptions,
          customHtmlBlockCursor: 0,
        }
        result = processTokensWithTiming(postResult as unknown as MarkdownToken[], postProcessOptions, timing)
      }
      else {
        // Otherwise assume it returned ParsedNode[] and use it as-is
        result = postResult as unknown as ParsedNode[]
      }
    }
  }

  // The structured-reuse path rebuilds nodes from the dirty tail. Reuse the
  // same window for HTML passes only when the previous pass kept every node
  // identity and the reused prefix contains no details blocks; otherwise the
  // passes must see the full result to merge across node boundaries.
  const reuseTailStart = runtime.structuredReuseTailStart
  const tailStart = reuseTailStart && reuseTailStart > 0 && reuseTailStart < result.length
    ? reuseTailStart
    : 0
  const prePassResult = result
  const hasPostTransformTokens = typeof post === 'function'
  const hasPostTransformNodes = typeof options.postTransformNodes === 'function'
  const settledCandidate = !isFinal && !options.isFragment && !hasPostTransformTokens
    ? runtime.settledHtmlPrefix
    : undefined
  const customHtmlTagsKey = (options.customHtmlTags ?? []).join('\0')
  let useSettledHtmlPrefix = false
  if (
    settledCandidate
    && settledCandidate.prePassCount > 0
    && settledCandidate.prePassCount <= prePassResult.length
    && tailStart >= settledCandidate.prePassCount
    && settledCandidate.includeSourceMap === (options.includeSourceMap === true)
    && settledCandidate.customHtmlTags === customHtmlTagsKey
    && settledCandidate.requireClosingStrong === options.requireClosingStrong
    && settledCandidate.validateLink === options.validateLink
    && runtime.sourceExtends(settledCandidate.source, safeMarkdown)
  ) {
    let refsMatch = true
    for (let i = 0; i < settledCandidate.prePassCount; i++) {
      if (prePassResult[i] !== settledCandidate.prePassNodesSnapshot[i]) {
        refsMatch = false
        break
      }
    }
    if (refsMatch) {
      const tailFirst = prePassResult[settledCandidate.prePassCount]
      if (!tailFirst) {
        useSettledHtmlPrefix = true
      }
      else {
        const tailFirstRange = getInternalNodeSourceRange(tailFirst, runtime)
        if (tailFirstRange && tailFirstRange.start >= settledCandidate.sourceCursorEnd)
          useSettledHtmlPrefix = true
      }
    }
  }

  const hasHtml = useSettledHtmlPrefix
    ? true
    : (!runtime.chunkUpdate?.start || options.isFragment
        ? hasTopLevelHtmlBlock(prePassResult)
        : false)
  let settledHtmlPrefixCount = 0
  if (hasHtml) {
    const htmlPassesStartedAt = timing ? getParserNow() : 0
    const htmlStructureContext: HtmlStructureContext = {
      getInternalNodeSourceRange: node => getInternalNodeSourceRange(node, runtime),
      markdownIt: md,
      parseFragment: (fragment, fragmentOptions) => parseMarkdownWithContext(fragment, fragmentOptions),
    }

    let prefix: ParsedNode[]
    let htmlInput: ParsedNode[]
    let htmlSourceStart: number
    let basePreCount: number
    let useHtmlTail = false
    if (useSettledHtmlPrefix && settledCandidate) {
      prefix = settledCandidate.postPassNodes
      htmlInput = prePassResult.slice(settledCandidate.prePassCount)
      htmlSourceStart = settledCandidate.sourceCursorEnd
      basePreCount = settledCandidate.prePassCount
      settledHtmlPrefixCount = settledCandidate.postPassNodes.length
    }
    else {
      const canReuseHtmlPrefix = tailStart > 0 && runtime.htmlPassIdentityPreserving
      const tailSourceStart = canReuseHtmlPrefix
        ? getInternalNodeSourceRange(prePassResult[tailStart]!, runtime)?.start
        : undefined
      let hasDetailsInPre = false
      for (let i = canReuseHtmlPrefix ? tailStart : 0; i < prePassResult.length; i++) {
        const node = prePassResult[i]!
        if (node.type === 'html_block' && String(node.tag ?? '').toLowerCase() === 'details') {
          hasDetailsInPre = true
          break
        }
      }
      useHtmlTail = canReuseHtmlPrefix
        && !hasDetailsInPre
        && tailSourceStart != null
      prefix = useHtmlTail ? prePassResult.slice(0, tailStart) : []
      htmlInput = useHtmlTail ? prePassResult.slice(tailStart) : prePassResult
      htmlSourceStart = useHtmlTail ? tailSourceStart! : 0
      basePreCount = useHtmlTail ? tailStart : 0
      if (useHtmlTail)
        settledHtmlPrefixCount = tailStart
    }

    let hasDetailsInput = false
    for (let i = 0; i < htmlInput.length; i++) {
      const node = htmlInput[i]!
      if (node.type === 'html_block' && String(node.tag ?? '').toLowerCase() === 'details') {
        hasDetailsInput = true
        break
      }
    }

    let htmlResult = mergeSplitTopLevelHtmlBlocks(
      htmlInput,
      isFinal,
      safeMarkdown,
      htmlStructureContext,
      internalOptions,
      htmlSourceStart,
    )
    const mergeIdentityPreserving = htmlResult.length === htmlInput.length
      && htmlResult.every((node, index) => node === htmlInput[index])
    // The merge mutates openers and can consume nodes still present in the pre-merge cache.
    if (!mergeIdentityPreserving && !options.isFragment)
      runtime.structuredStream = undefined

    const detailsBoundaries: DetailsBlockBoundaryRecord[] | undefined
      = !isFinal && !options.isFragment && !hasPostTransformTokens && mergeIdentityPreserving && hasDetailsInput
        ? []
        : undefined
    if (hasDetailsInput)
      htmlResult = combineStructuredDetailsHtmlBlocks(htmlResult, safeMarkdown, htmlStructureContext, internalOptions, isFinal, htmlSourceStart, detailsBoundaries)[0]
    htmlResult = structureGenericHtmlBlockChildren(htmlResult, htmlStructureContext, internalOptions, isFinal)
    result = (useSettledHtmlPrefix || useHtmlTail) ? prefix.concat(htmlResult) : htmlResult
    runtime.htmlPassIdentityPreserving = !useSettledHtmlPrefix && !hasDetailsInput && mergeIdentityPreserving

    // Build or advance settledHtmlPrefix for closed HTML / <details> blocks.
    if (!isFinal && !options.isFragment && !hasPostTransformTokens) {
      const maxDeltaPre = runtime.structuredStream
        ? Math.min(htmlInput.length - 1, Math.max(0, runtime.structuredStream.stableGroupCount - basePreCount))
        : htmlInput.length - 1
      if (mergeIdentityPreserving && maxDeltaPre > 0) {
        let deltaPre = 0
        let deltaPost = 0
        let nextCursor = htmlSourceStart

        if (detailsBoundaries) {
          for (let b = 0; b < detailsBoundaries.length; b++) {
            const rec = detailsBoundaries[b]!
            if (!rec.closed)
              break
            if (rec.preEnd > maxDeltaPre)
              break
            const postNode = htmlResult[rec.postEnd - 1]
            if ((postNode as { loading?: boolean } | undefined)?.loading === true)
              break
            if (postNode?.type === 'html_block' && String(postNode.tag ?? '').toLowerCase() === 'details') {
              const trailingNewlineSafe = rec.rawEnd < safeMarkdown.length
                && (rec.endsWithNewline
                  || (safeMarkdown.charCodeAt(rec.rawEnd) !== 10 && safeMarkdown.charCodeAt(rec.rawEnd) !== 13))
              if (!trailingNewlineSafe)
                break
            }
            const nextPreNode = htmlInput[rec.preEnd]
            const nextRange = nextPreNode ? getInternalNodeSourceRange(nextPreNode, runtime) : undefined
            if (nextRange && rec.cursor >= 0 && nextRange.start >= rec.cursor && rec.cursor < safeMarkdown.length) {
              deltaPre = rec.preEnd
              deltaPost = rec.postEnd
              nextCursor = rec.cursor
            }
          }
        }
        else if (!hasDetailsInput && htmlResult.length === htmlInput.length) {
          let runningCursor = htmlSourceStart
          for (let k = 0; k < maxDeltaPre; k++) {
            const postNode = htmlResult[k]!
            if ((postNode as { loading?: boolean }).loading === true)
              break
            const range = getInternalNodeSourceRange(postNode, runtime)
            if (!range)
              break
            runningCursor = Math.max(runningCursor, range.end)
            const nextPreNode = htmlInput[k + 1]
            const nextRange = nextPreNode ? getInternalNodeSourceRange(nextPreNode, runtime) : undefined
            if (nextRange && nextRange.start >= runningCursor && runningCursor < safeMarkdown.length) {
              deltaPre = k + 1
              deltaPost = k + 1
              nextCursor = runningCursor
            }
          }
        }

        if (useSettledHtmlPrefix && settledCandidate) {
          if (deltaPre > 0) {
            for (let k = 0; k < deltaPre; k++)
              settledCandidate.prePassNodesSnapshot.push(htmlInput[k]!)
            for (let k = 0; k < deltaPost; k++)
              settledCandidate.postPassNodes.push(htmlResult[k]!)
            settledCandidate.prePassCount += deltaPre
            settledCandidate.sourceCursorEnd = nextCursor
          }
          settledCandidate.source = safeMarkdown
        }
        else if (deltaPre > 0) {
          const basePreNodes = basePreCount > 0 ? prePassResult.slice(0, basePreCount) : []
          const basePostNodes = useHtmlTail ? prefix.slice() : []
          for (let k = 0; k < deltaPre; k++)
            basePreNodes.push(htmlInput[k]!)
          for (let k = 0; k < deltaPost; k++)
            basePostNodes.push(htmlResult[k]!)
          runtime.settledHtmlPrefix = {
            prePassCount: basePreCount + deltaPre,
            prePassNodesSnapshot: basePreNodes,
            postPassNodes: basePostNodes,
            sourceCursorEnd: nextCursor,
            source: safeMarkdown,
            includeSourceMap: options.includeSourceMap === true,
            customHtmlTags: customHtmlTagsKey,
            requireClosingStrong: options.requireClosingStrong,
            validateLink: options.validateLink,
          }
        }
        else if (!useSettledHtmlPrefix) {
          runtime.settledHtmlPrefix = undefined
        }
      }
      else if (useSettledHtmlPrefix && settledCandidate && mergeIdentityPreserving) {
        settledCandidate.source = safeMarkdown
      }
      else if (!mergeIdentityPreserving) {
        runtime.settledHtmlPrefix = undefined
      }
    }

    if (timing)
      addTiming(timing, 'htmlBlockPassesMs', getParserNow() - htmlPassesStartedAt)
  }
  else {
    runtime.htmlPassIdentityPreserving = true
    if (!options.isFragment)
      runtime.settledHtmlPrefix = undefined
  }

  if (isFinal)
    finalizeHtmlBlockLoading(result)

  result = applyPostTransformNodes(result, options) as ParsedNode[]

  if (!options.isFragment) {
    const mdState = md as unknown as Record<string, unknown>
    if (isFinal || hasPostTransformTokens || hasPostTransformNodes) {
      mdState.__markstreamLastReusePrefixCount = 0
      runtime.lastReturnedTopLevelNodes = undefined
    }
    else {
      const structuredReusePrefix = tailStart > 0
        ? tailStart
        : (runtime.chunkUpdate?.start ?? 0)
      const candidatePrefix = hasHtml
        ? Math.min(structuredReusePrefix, settledHtmlPrefixCount)
        : structuredReusePrefix
      const prevReturned = runtime.lastReturnedTopLevelNodes
      let verifiedPrefix = 0
      if (prevReturned && candidatePrefix > 0) {
        const limit = Math.min(candidatePrefix, result.length, prevReturned.length)
        while (verifiedPrefix < limit && result[verifiedPrefix] === prevReturned[verifiedPrefix])
          verifiedPrefix++
      }
      mdState.__markstreamLastReusePrefixCount = verifiedPrefix
      runtime.lastReturnedTopLevelNodes = result
    }
  }

  if (options.debug) {
    console.log('Parsed Markdown Tree Structure:', result)
  }
  return finishTimedParse(result, timing, parseStartedAt)
}

export function parseMarkdownToStructure(
  markdown: string,
  md: MarkdownIt,
  options: ParseOptions = {},
): ParsedNode[] {
  const sourceMarkdown = (markdown ?? '').toString()
  const runtime = getParserRuntime(md)
  const validateLink = resolveValidateLink(md, options)
  const context = createParseContext(options, {
    markdownIt: md,
    runtime,
    validateLink,
  })
  const mdState = md as unknown as Record<string, unknown>
  mdState.__markstreamLastReusePrefixCount = 0
  runtime.beginRootParse(sourceMarkdown, {
    customHtmlTags: (options.customHtmlTags ?? []).join('\0'),
    hasCustomParserExtensions: mdState.__markstreamHasCustomParserExtensions === true,
    includeSourceMap: options.includeSourceMap === true,
    postTransformNodes: options.postTransformNodes,
    postTransformTokens: options.postTransformTokens,
    preTransformTokens: options.preTransformTokens,
    requireClosingStrong: options.requireClosingStrong,
    reuseStableTopLevelNodes: options.reuseStableTopLevelNodes === true,
    streamParse: options.streamParse,
    validateLink,
  })

  try {
    const reuseStartedAt = options.parserMetrics ? getParserNow() : 0
    const reused = reuseFinalizedStreamNodes(runtime, sourceMarkdown, context)
    if (reused) {
      addTiming(options.parserMetrics, 'processTokensReusedTopLevelNodes', reused.length)
      runtime.resetStreamOnly()
      if (options.debug)
        console.log('Parsed Markdown Tree Structure:', reused)
      return finishTimedParse(reused, options.parserMetrics, reuseStartedAt)
    }
    if (options.final === true && !context.isFragment && runtime.safeMarkdown)
      runtime.resetDocument(true)
    return parseMarkdownWithContext(sourceMarkdown, context)
  }
  finally {
    runtime.finishRootParse(options.final === true)
  }
}

export { buildAllowedHtmlTagSet } from './html-tag-sets'
export { parseInlineTokens }
