import type { MarkdownIt, Token } from '../markdown-it-types'
import type { ListItemNode, MarkdownToken, ParsedNode, ParseOptions, TableRowNode } from '../types'
import type { LinkifyDemotionContext } from './linkifyHeuristics'

export interface ExplicitBracketMathContext {
  fenceChar: '`' | '~' | ''
  fenceInBlockquote: boolean
  fenceInList: boolean
  fenceLen: number
  fenceListIndent: number
  inDollarMath: boolean
  inFence: boolean
  inMath: boolean
  listContentIndent: number | null
  dollarMathOpenOffset: number | null
  mathOpenOffset: number | null
}

export interface ExplicitBracketMathStreamState {
  committedContext: ExplicitBracketMathContext
  context: ExplicitBracketMathContext
  lineBuffer: string
}

export interface SafeMarkdownGroundScannerState {
  scannedOffset: number
  inFence: boolean
  fenceChar: '`' | '~' | ''
  fenceLen: number
  inDollarMath: boolean
  inBracketMath: boolean
  inComment: boolean
  inDeclaration: boolean
  inPI: boolean
  customBlockStack: string[]
  standardHtmlStack: string[]
  lineBuffer: string
  lastGroundBlankOffset: number
  lastGroundBlankPrevLineEnd: number
}

export interface SafeMarkdownCustomHtmlCheckpoint {
  rawOffset: number
  safeOffset: number
  scanner: SafeMarkdownGroundScannerState
}

export interface SafeMarkdownRuntimeState {
  source: string
  safeMarkdown: string
  mode: string
  unchangedRawTail?: string
  cannotBeStandaloneHtml?: boolean
  noMathBoundaryOpener?: boolean
  customHtmlCheckpoint?: SafeMarkdownCustomHtmlCheckpoint
}

export interface SettledBlockPrefixState {
  source: string
  cutCharOffset: number
  cutLine: number
  cutTokenCount: number
  assembledTokens: Token[]
  prefixReferences?: Record<string, unknown>
}

export interface GrowingListPrefixState {
  source: string
  listOpenTokenIndex: number
  listOpenToken: Token
  cutTokenIndex: number
  cutCharOffset: number
  cutLine: number
  assembledTokens: Token[]
  prefixReferences?: Record<string, unknown>
}

export interface CachedListItemEntry {
  endToken: MarkdownToken
  tokenCount: number
  includeSourceMap: boolean
  requireClosingStrong: boolean | undefined
  validateLink: ParseOptions['validateLink']
  final: boolean
  seedLinkifyMask: number
  afterLinkifyMask: number
  triggerRaws: string[]
  node: ListItemNode
}

export interface CachedTableRowsEntry {
  headerKey: string
  final: boolean
  requireClosingStrong: boolean | undefined
  validateLink: ParseOptions['validateLink']
  customHtmlTagsKey: string
  linkifyMask: number
  rows: Array<{ rowKey: string, node: TableRowNode }>
}

export interface SettledHtmlPrefixState {
  prePassCount: number
  prePassNodesSnapshot: ParsedNode[]
  postPassNodes: ParsedNode[]
  sourceCursorEnd: number
  source: string
  includeSourceMap: boolean
  customHtmlTags: string
  requireClosingStrong: boolean | undefined
  validateLink: ParseOptions['validateLink']
}

export interface TolerantMathBoundaryRuntimeState {
  explicitBracketMath: ExplicitBracketMathStreamState
  source: string
  key: string | null
  pendingCandidate: boolean
  scanWindow: {
    lineOffset: number
    windowStart: number
  }
}

export interface PendingExplicitMathTailRuntimeState {
  source: string
  state: ExplicitBracketMathStreamState
  closedOpenMath: boolean
}

export interface StructuredStreamGroupBoundary {
  firstToken: MarkdownToken
  lastToken: MarkdownToken
  tokenCount: number
}

export interface StructuredStreamRuntimeState {
  groupBoundaries: StructuredStreamGroupBoundary[]
  /** Absolute token indices where each reusable group starts. */
  groupStarts: number[]
  /** Number of top-level tokens when this cache was written. */
  tokenCount: number
  /** Reference to the token array from the parse that produced this cache. */
  tokens: MarkdownToken[]
  /** Whether any top-level group is a single-token (non-paired) reusable type. */
  mixed: boolean
  source: string
  nodes: ParsedNode[]
  hasTopLevelHtml?: boolean
  contexts?: (LinkifyDemotionContext | undefined)[]
  linkifyDemotionContext?: LinkifyDemotionContext
  customHtmlBlockCursors?: number[]
  customHtmlTags?: string
  hasReferences?: boolean
  referenceDefinitions?: Record<string, unknown>
  stableGroupCount: number
  requireClosingStrong: boolean | undefined
  validateLink: ParseOptions['validateLink']
}

export interface SiblingHtmlChildrenRuntimeState {
  blocks: string[]
  children: ParsedNode[][]
  customHtmlTags: string
  final: boolean
  requireClosingStrong: boolean | undefined
  validateLink: ParseOptions['validateLink']
}

export interface SourceLineOffsetsRuntimeState {
  /** The safe-markdown source the offsets were computed for. */
  source: string
  /** Position after the k-th newline (offsets[0] = 0). */
  offsets: number[]
}

/**
 * Resolve (and cache) the line-start offsets for a source string.
 *
 * Streaming commits grow the source append-only, so a previously cached
 * offset array can be extended by scanning only the appended tail instead of
 * re-scanning the whole document on every commit (the previous behavior
 * rebuilt the offsets from scratch once per parse). Correctness is preserved
 * by keying on the actual string: if the new source is not an extension of
 * the cached one, the cache is rebuilt from scratch.
 */
export function getCachedSourceLineOffsets(runtime: ParserRuntime, source: string): number[] {
  if (runtime.inSliceTokenize)
    return computeSourceLineOffsets(source)

  const cached = runtime.sourceLineOffsets

  if (cached?.source === source)
    return cached.offsets

  if (cached && source.length > cached.source.length && runtime.sourceExtends(cached.source, source)) {
    const offsets = cached.offsets
    const start = cached.source.length
    const chunk = runtime.getSafeChunk(cached.source, source)
    const scan = chunk ?? source
    const base = chunk === undefined ? 0 : start
    // A trailing CR already started a line. If LF arrives separately,
    // replace that offset rather than counting the same break twice.
    if (cached.source.endsWith('\r') && scan.charCodeAt(start - base) === 10)
      offsets.pop()
    appendLineOffsets(offsets, scan, start - base, base)
    cached.source = source
    return offsets
  }

  const offsets = computeSourceLineOffsets(source)
  runtime.sourceLineOffsets = { source, offsets }
  return offsets
}

/**
 * Line-start offsets for one source string. Pure, no caching.
 */
export function computeSourceLineOffsets(source: string): number[] {
  const offsets = [0]
  appendLineOffsets(offsets, source, 0, 0)
  return offsets
}

// Use the same CR, LF and CRLF boundaries as markdown-it's normalization.
function appendLineOffsets(offsets: number[], source: string, start: number, base: number) {
  for (let i = start; i < source.length; i++) {
    const code = source.charCodeAt(i)
    if (code === 10 || (code === 13 && source.charCodeAt(i + 1) !== 10))
      offsets.push(base + i + 1)
  }
}

export interface ParserRuntimeSemantics {
  customHtmlTags: string
  hasCustomParserExtensions: boolean
  includeSourceMap: boolean
  postTransformNodes: ParseOptions['postTransformNodes']
  postTransformTokens: ParseOptions['postTransformTokens']
  preTransformTokens: ParseOptions['preTransformTokens']
  requireClosingStrong: boolean | undefined
  reuseStableTopLevelNodes: boolean
  streamParse: ParseOptions['streamParse']
  validateLink: ParseOptions['validateLink']
}

const parserRuntimes = new WeakMap<object, ParserRuntime>()
const wrappedMarkdownItInstances = new WeakSet<object>()
const wrappedStreamInstances = new WeakSet<object>()

function sameSemantics(left: ParserRuntimeSemantics, right: ParserRuntimeSemantics) {
  return left.customHtmlTags === right.customHtmlTags
    && left.hasCustomParserExtensions === right.hasCustomParserExtensions
    && left.includeSourceMap === right.includeSourceMap
    && left.postTransformNodes === right.postTransformNodes
    && left.postTransformTokens === right.postTransformTokens
    && left.preTransformTokens === right.preTransformTokens
    && left.requireClosingStrong === right.requireClosingStrong
    && left.reuseStableTopLevelNodes === right.reuseStableTopLevelNodes
    && left.streamParse === right.streamParse
    && left.validateLink === right.validateLink
}

export class ParserRuntime {
  readonly markdownIt: MarkdownIt
  safeMarkdown?: SafeMarkdownRuntimeState
  tolerantMathBoundary?: TolerantMathBoundaryRuntimeState
  pendingExplicitMathTail?: PendingExplicitMathTailRuntimeState
  readonly streamParseEnvs = new Map<string, Record<string, unknown>>()
  topLevelStreamParseMode?: string
  chunkUpdate?: { previous: string, source: string, chunk: string, safeChunk?: string, start: number, tokenStart: number, coreSourceStart: number | null, appended: boolean }
  tokenizerSource?: string
  tokenizerReferenceBoundary?: number
  lastTokenizerTokenStart?: number
  inSliceTokenize = false
  streamTokenizerSynced = false
  settledBlockPrefix?: SettledBlockPrefixState
  growingListPrefix?: GrowingListPrefixState
  tokenizerHasFootnoteSyntax?: boolean
  tokenizerHasRefDefSyntax?: boolean
  tokenizerHasTaskListSyntax?: boolean
  tokenizerScanCursor?: number
  structuredStream?: StructuredStreamRuntimeState
  /**
   * Number of reused (stable) prefix nodes when the last
   * processTopLevelTokensWithReuse call actually reused nodes; undefined when
   * it re-processed the whole document. Lets downstream passes tail-window.
   */
  structuredReuseTailStart?: number
  htmlPassIdentityPreserving = false
  settledHtmlPrefix?: SettledHtmlPrefixState
  lastProcessCustomHtmlBlockCursors?: number[]
  lastReturnedTopLevelNodes?: ParsedNode[]
  /**
   * Stitched `<details>` output cache keyed by the pre-pass details opener
   * html_block node. Reused prefix details keep the same opener object across
   * appends, so combineStructuredDetailsHtmlBlocks can skip re-parsing and
   * re-rendering the (unchanged) middle of closed details on every append.
   */
  detailsStitchCache = new WeakMap<object, { openRaw: string, openStart: number, closeRaw: string, explicitClose: boolean, closeSliceEnd: number, middleSource: string, mergedRaw: string, node: ParsedNode }>()
  listItemNodeCache = new WeakMap<object, CachedListItemEntry>()
  tableRowCache = new Map<number, CachedTableRowsEntry>()
  siblingHtmlChildren?: SiblingHtmlChildrenRuntimeState
  normalizedHtmlTail?: { start: number, source: string, raw: string }
  nodeSourceRanges = new WeakMap<object, { start: number, end: number }>()
  sourceLineOffsets?: SourceLineOffsetsRuntimeState
  private documentSource?: string
  private semantics?: ParserRuntimeSemantics
  private sourceRelationPrevious?: string
  private sourceRelationCurrent?: string
  private finalized = false
  private resettingStream = false
  private streamStateActive = false
  private streamResetInCurrentRootParse = false

  constructor(markdownIt: MarkdownIt) {
    this.markdownIt = markdownIt
  }

  getSafeChunk(previousSource: string, currentSource: string) {
    const update = this.chunkUpdate
    if (update?.previous === previousSource && update.source === currentSource)
      return update.safeChunk
  }

  sourceExtends(previousSource: string, currentSource: string) {
    if (this.sourceRelationPrevious === previousSource && this.sourceRelationCurrent === currentSource)
      return true

    // Slice equality takes V8's fast string comparison path for long prefixes.
    if (currentSource.slice(0, previousSource.length) !== previousSource)
      return false

    this.rememberSourceExtension(previousSource, currentSource)
    return true
  }

  rememberSourceExtension(previousSource: string, currentSource: string) {
    this.sourceRelationPrevious = previousSource
    this.sourceRelationCurrent = currentSource
  }

  beginRootParse(source: string, semantics: ParserRuntimeSemantics) {
    this.streamResetInCurrentRootParse = false
    const update = this.chunkUpdate
    const trustedAppend = update && update.source === source && update.previous === this.documentSource
    const sourceChangedNonAppend = !trustedAppend && this.documentSource !== undefined
      && source !== this.documentSource
      && !this.sourceExtends(this.documentSource, source)
    const semanticsChanged = this.semantics !== undefined && !sameSemantics(this.semantics, semantics)

    if (this.finalized || sourceChangedNonAppend || semanticsChanged)
      this.resetDocument(this.streamStateActive)

    if (trustedAppend)
      this.rememberSourceExtension(update.previous, source)

    this.finalized = false
    this.documentSource = source
    this.semantics = semantics
  }

  finishRootParse(final: boolean) {
    // Relation sharing is scoped to one root parse; do not retain its previous source.
    this.sourceRelationPrevious = undefined
    this.sourceRelationCurrent = undefined

    if (!final)
      return

    this.clearDocumentCaches()
    this.documentSource = undefined
    this.semantics = undefined
    this.finalized = true
  }

  resetForFinalAutoParse() {
    if (!this.streamResetInCurrentRootParse)
      this.resetStreamOnly()
    this.clearDocumentCaches()
  }

  markStreamParseStarted() {
    this.streamStateActive = true
  }

  resetDocument(resetStream: boolean) {
    if (resetStream)
      this.resetStreamOnly()
    this.clearDocumentCaches()
    this.documentSource = undefined
    this.semantics = undefined
    this.finalized = false
  }

  resetStreamOnly() {
    const stream = this.markdownIt.stream
    const reset = stream?.reset
    if (!stream || typeof reset !== 'function')
      return

    this.tokenizerSource = undefined
    this.tokenizerReferenceBoundary = undefined
    this.lastTokenizerTokenStart = undefined
    this.streamTokenizerSynced = false
    this.growingListPrefix = undefined
    this.resettingStream = true
    try {
      reset.call(stream)
      this.streamStateActive = false
      this.streamResetInCurrentRootParse = true
    }
    finally {
      this.resettingStream = false
    }
  }

  isResettingStream() {
    return this.resettingStream
  }

  handleExternalStreamReset() {
    this.tokenizerSource = undefined
    this.tokenizerReferenceBoundary = undefined
    this.lastTokenizerTokenStart = undefined
    this.streamStateActive = false
    this.streamResetInCurrentRootParse = true
    this.clearDocumentCaches()
    this.documentSource = undefined
    this.semantics = undefined
    this.finalized = false
  }

  invalidateConfiguration() {
    this.resetDocument(true)
  }

  dispose() {
    this.resetDocument(true)
    parserRuntimes.delete(this.markdownIt as unknown as object)
  }

  private clearDocumentCaches() {
    this.safeMarkdown = undefined
    this.tolerantMathBoundary = undefined
    this.pendingExplicitMathTail = undefined
    this.streamParseEnvs.clear()
    this.topLevelStreamParseMode = undefined
    this.inSliceTokenize = false
    this.streamTokenizerSynced = false
    this.settledBlockPrefix = undefined
    this.growingListPrefix = undefined
    this.tokenizerHasFootnoteSyntax = undefined
    this.tokenizerHasRefDefSyntax = undefined
    this.tokenizerHasTaskListSyntax = undefined
    this.tokenizerScanCursor = undefined
    this.structuredStream = undefined
    this.structuredReuseTailStart = undefined
    this.htmlPassIdentityPreserving = false
    this.settledHtmlPrefix = undefined
    this.lastProcessCustomHtmlBlockCursors = undefined
    this.lastReturnedTopLevelNodes = undefined
    this.siblingHtmlChildren = undefined
    this.normalizedHtmlTail = undefined
    this.detailsStitchCache = new WeakMap()
    this.listItemNodeCache = new WeakMap()
    this.tableRowCache.clear()
    this.nodeSourceRanges = new WeakMap()
    this.sourceLineOffsets = undefined
    this.sourceRelationPrevious = undefined
    this.sourceRelationCurrent = undefined
  }
}

function wrapMarkdownItBoundaries(md: MarkdownIt) {
  const owner = md as unknown as object
  const ownerState = md as unknown as Record<string, unknown>
  if (!wrappedMarkdownItInstances.has(owner)) {
    wrappedMarkdownItInstances.add(owner)

    md.core.ruler.before('inline', 'markstream_fragment_references', ({ env }: {
      env: {
        __markstreamOuterReferences?: Record<string, unknown>
        __markstreamStableReferences?: Record<string, unknown>
        references?: Record<string, unknown>
      }
    }) => {
      const outer = env.__markstreamOuterReferences
      if (outer) {
        // The block pass has collected local definitions. Look up missing labels in the parent.
        env.references = Object.setPrototypeOf(env.references ?? {}, outer)
      }
      else if (env.__markstreamStableReferences) {
        env.references ??= env.__markstreamStableReferences
      }
    })

    const originalUse = md.use
    md.use = function (this: MarkdownIt, ...args: Parameters<MarkdownIt['use']>) {
      try {
        ownerState.__markstreamHasCustomParserExtensions = true
        return Reflect.apply(originalUse, this, args)
      }
      finally {
        parserRuntimes.get(owner)?.invalidateConfiguration()
      }
    } as MarkdownIt['use']

    const originalSet = md.set
    md.set = function (this: MarkdownIt, ...args: Parameters<MarkdownIt['set']>) {
      try {
        return Reflect.apply(originalSet, this, args)
      }
      finally {
        parserRuntimes.get(owner)?.invalidateConfiguration()
      }
    } as MarkdownIt['set']
  }

  const stream = md.stream
  if (!stream || typeof stream.reset !== 'function')
    return

  const streamOwner = stream as unknown as object
  if (wrappedStreamInstances.has(streamOwner))
    return
  wrappedStreamInstances.add(streamOwner)

  const originalReset = stream.reset
  stream.reset = function (this: NonNullable<MarkdownIt['stream']>, ...args: Parameters<NonNullable<typeof originalReset>>) {
    const runtime = parserRuntimes.get(owner)
    try {
      return Reflect.apply(originalReset, this, args)
    }
    finally {
      if (!runtime?.isResettingStream())
        runtime?.handleExternalStreamReset()
    }
  }
}

export function getParserRuntime(md: MarkdownIt) {
  const owner = md as unknown as object
  let runtime = parserRuntimes.get(owner)
  if (!runtime) {
    runtime = new ParserRuntime(md)
    parserRuntimes.set(owner, runtime)
  }
  wrapMarkdownItBoundaries(md)
  return runtime
}

export function disposeParserRuntime(md: MarkdownIt) {
  parserRuntimes.get(md as unknown as object)?.dispose()
}
