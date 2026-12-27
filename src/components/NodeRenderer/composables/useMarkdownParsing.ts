import type {
  MarkdownIt,
  ParsedNode,
} from 'stream-markdown-parser'
import type { ComputedRef } from 'vue'
import type { CustomComponents } from '../../../types'
import type { NodeRendererProps } from '../../../types/node-renderer-props'
import {
  BLOCKED_HTML_TAGS,
  EXTENDED_STANDARD_HTML_TAGS,
  getMarkdown,
  mergeCustomHtmlTags,
  normalizeCustomHtmlTagName,
  parseMarkdownToStructure,
  resolveCustomHtmlTags,
} from 'stream-markdown-parser'
import { computed, getCurrentInstance, inject, markRaw, onScopeDispose, ref, watch } from 'vue'
import { getCustomCodeLanguageComponent } from '../../../utils/customCodeLanguageComponent'
import { extendParagraph } from '../../../utils/extendParagraph'
import { isReservedNodeComponentKey } from '../../../utils/nodeComponents'

type RendererParseOptions = NonNullable<NodeRendererProps['parseOptions']>
interface StreamStatsLike {
  total?: number
  cacheHits?: number
  appendHits?: number
  tailHits?: number
  fullParses?: number
  chunkedParses?: number
  lastMode?: string
}

interface ParserTimingMetrics {
  tokenCloneMs?: number
  processTokensInputTokens?: number
  processTokensReusedTopLevelNodes?: number
  processTokensMs?: number
  safeMarkdownMs?: number
  tokenizeMs?: number
  htmlBlockPassesMs?: number
  parseMarkdownToStructureTotalMs?: number
}

interface ParsedNodeSignatureTimingMetrics {
  /** Instrumented wall time for timed signature calls, including timing overhead. */
  signatureMs: number
  stabilizeSignatureMs: number
  primeSignatureMs: number
  signatureCallCount: number
  stabilizeSignatureCallCount: number
  primeSignatureCallCount: number
}

interface ParsedNodeStabilizeMetrics {
  /** Count of reused nodes anywhere in nextNodes, including unchanged suffix nodes after dirtyStartIndex. */
  reusedNodeCount: number
  /** First boundary where previousNodes and nextNodes diverge; -1 means no dirty tail. */
  dirtyStartIndex: number
  /** Count of stable leading nodes in nextNodes. */
  stablePrefixNodeCount: number
  /** Count of nodes in the dirty tail across previousNodes and nextNodes. */
  dirtyTailNodeCount: number
}

interface ParsedNodeStabilizeResult {
  nodes: ParsedNode[]
  metrics: ParsedNodeStabilizeMetrics
}

interface ParsedNodeStabilizeOptions {
  isCustomBoundaryNode?: (node: ParsedNode) => boolean
  reuseDirtyTail?: boolean
  scanStartIndex?: number
}

type GlobalReferenceScanner = (
  previous: string,
  next: string,
  knownPrefixExtension?: boolean,
) => [
  mayAffectGlobalReferences: boolean,
  scannedChars: number,
]

export interface MarkdownParsingOptions {
  instanceMsgId: string
  renderContent: ComputedRef<string>
  effectiveFinal: ComputedRef<boolean | undefined>
  smoothStreamingEnabled?: ComputedRef<boolean>
  debugPerformanceEnabled: ComputedRef<boolean>
  customComponentsMap?: ComputedRef<Partial<CustomComponents>>
  /**
   * Optional override for leading-idle + steady-state 1/rAF burst coalescing.
   * Defaults to `!isTestEnv` (enabled in real browsers, synchronous in Vitest).
   */
  frameCoalescing?: boolean
  logPerf: (label: string, data: Record<string, unknown>) => void
}

interface ChunkPatch { start: number, nodes: ParsedNode[] }
type CreateChunkParser = (md: MarkdownIt) => { append: (chunk: string) => ChunkPatch }

interface ExternalFrameCoalesceBridge {
  isActive: () => boolean
  takeCoalescedCount: () => number
}

export interface MarkdownParsingState {
  effectiveCustomHtmlTags: ComputedRef<readonly string[]>
  effectiveCustomHtmlTagsSet: ComputedRef<Set<string>>
  mdBase: ComputedRef<MarkdownIt>
  mdInstance: ComputedRef<MarkdownIt>
  mergedParseOptions: ComputedRef<RendererParseOptions>
  getParsedNodesDirtyStartIndex: () => number
  getParsedNodesRevision: () => number
  wasLastCommitPrefixAppend?: () => boolean
  parsedNodes: ComputedRef<ParsedNode[]>
}

function getAutoCustomHtmlTags(mapping: Partial<CustomComponents>) {
  return Object.entries(mapping)
    .map(([key, component]) => {
      const normalized = normalizeCustomHtmlTagName(key)
      return component != null
        && normalized
        && !isReservedNodeComponentKey(normalized)
        && !EXTENDED_STANDARD_HTML_TAGS.has(normalized)
        && !BLOCKED_HTML_TAGS.has(normalized)
        ? normalized
        : ''
    })
    .filter(Boolean)
}

function getCustomComponentsReuseKey(mapping: Partial<CustomComponents>) {
  return JSON.stringify(
    Object.entries(mapping)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, component]) => [key, getIdentityKey(component)]),
  )
}

// The reuse key is a pure function of the mapping's identity (component
// references are stable); cache it per mapping object so the JSON.stringify +
// sort + identity lookups don't rerun on every streaming commit. A new mapping
// reference still recomputes, so a consumer passing a fresh object per render
// simply misses the cache.
const customComponentsReuseKeyCache = new WeakMap<object, string>()

function getCachedCustomComponentsReuseKey(mapping: Partial<CustomComponents>) {
  const object = mapping as object
  const cached = customComponentsReuseKeyCache.get(object)
  if (cached !== undefined)
    return cached
  const key = getCustomComponentsReuseKey(mapping)
  customComponentsReuseKeyCache.set(object, key)
  return key
}

const hasOwn = Object.prototype.hasOwnProperty

function isTestEnvironment() {
  if (typeof globalThis === 'undefined')
    return false

  const nodeProc = Reflect.get(globalThis, 'process') as {
    env?: {
      NODE_ENV?: string
      VITEST?: string
    }
  } | undefined

  return nodeProc?.env?.NODE_ENV === 'test' || Boolean(nodeProc?.env?.VITEST)
}

function scheduleAnimationFrame(callback: FrameRequestCallback): number | null {
  if (typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function')
    return globalThis.requestAnimationFrame(callback)
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
    return window.requestAnimationFrame(callback)
  return null
}

function cancelScheduledAnimationFrame(id: number) {
  if (typeof globalThis !== 'undefined' && typeof globalThis.cancelAnimationFrame === 'function')
    globalThis.cancelAnimationFrame(id)
  else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function')
    window.cancelAnimationFrame(id)
}

function isPrefixExtension(previous: string, next: string): boolean {
  const prevLen = previous.length
  if (prevLen === 0)
    return true
  if (next.length < prevLen)
    return false
  if (next === previous)
    return true
  if (
    next.charCodeAt(prevLen - 1) !== previous.charCodeAt(prevLen - 1)
    || next.charCodeAt(0) !== previous.charCodeAt(0)
    || (prevLen > 2 && next.charCodeAt(prevLen >> 1) !== previous.charCodeAt(prevLen >> 1))
  ) {
    return false
  }
  return next.slice(0, prevLen) === previous
}

function cloneParsedValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== 'object')
    return value
  const existing = seen.get(value)
  if (existing !== undefined)
    return existing
  if (Array.isArray(value)) {
    const cloned = Array.from({ length: value.length })
    seen.set(value, cloned)
    for (let i = 0; i < value.length; i++)
      cloned[i] = cloneParsedValue(value[i], seen)
    return cloned
  }
  const record = value as Record<string, unknown>
  const cloned: Record<string, unknown> = {}
  seen.set(value, cloned)
  for (const key in record) {
    if (hasOwn.call(record, key))
      cloned[key] = cloneParsedValue(record[key], seen)
  }
  return cloned
}

function cloneParsedNodeTree(node: ParsedNode): ParsedNode {
  return cloneParsedValue(node, new WeakMap<object, unknown>()) as ParsedNode
}

function hasCustomComponentBoundary(
  node: ParsedNode,
  mapping: Partial<CustomComponents>,
  cache: WeakMap<object, boolean>,
): boolean {
  const object = node as object
  const cached = cache.get(object)
  if (cached !== undefined)
    return cached

  const rawType: unknown = node.type
  const type = (typeof rawType === 'string' ? rawType : String(rawType ?? '')).trim().toLowerCase()
  if (mapping[type]) {
    cache.set(object, true)
    return true
  }

  if (type === 'code_block') {
    const language = String((node as ParsedNode & { language?: string }).language ?? '').trim().toLowerCase()
    if (language && getCustomCodeLanguageComponent(mapping, language)) {
      cache.set(object, true)
      return true
    }
    cache.set(object, false)
    return false
  }

  const record = node as ParsedNode & Record<string, unknown>
  cache.set(object, false)
  let hasBoundary = false
  for (const key in record) {
    if (!hasOwn.call(record, key))
      continue
    const value = record[key]
    if (value === null || typeof value !== 'object')
      continue
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const child = value[i]
        if (isParsedNodeLike(child) && hasCustomComponentBoundary(child, mapping, cache)) {
          hasBoundary = true
          break
        }
      }
      if (hasBoundary)
        break
    }
    else if (isParsedNodeLike(value) && hasCustomComponentBoundary(value, mapping, cache)) {
      hasBoundary = true
      break
    }
  }
  if (hasBoundary)
    cache.set(object, true)
  return hasBoundary
}

const MAX_CUSTOM_TAG_MD_CACHE = 16
const DEFAULT_PARSE_COALESCE_MS = 80
const STREAM_STAT_COUNTER_KEYS: Array<keyof StreamStatsLike> = [
  'total',
  'cacheHits',
  'appendHits',
  'tailHits',
  'fullParses',
  'chunkedParses',
]
const PARSE_TIMING_KEYS: Array<keyof ParserTimingMetrics> = [
  'tokenCloneMs',
  'processTokensInputTokens',
  'processTokensReusedTopLevelNodes',
  'processTokensMs',
  'safeMarkdownMs',
  'tokenizeMs',
  'htmlBlockPassesMs',
  'parseMarkdownToStructureTotalMs',
]
const STRUCTURAL_OBJECT_FIELDS = new Set([
  'attrs',
  'data',
  'items',
  'header',
  'payload',
  'props',
  'rows',
  'cells',
  'term',
  'definition',
  'sourceMap',
])
const TEXT_SIGNATURE_FIELDS = ['raw', 'content', 'code', 'originalCode', 'updatedCode']
const MAX_SIGNATURE_DEPTH = 6
const MAX_SIGNATURE_KEYS = 80
const MAX_SIGNATURE_ARRAY_ITEMS = 200
const MAX_SIGNATURE_STRING_CHARS = 8192
const MAX_CHEAP_NODE_KEY_DEPTH = 6
const objectIdentityIds = new WeakMap<object, number>()
const nodeSignatureCache = new WeakMap<object, string>()
let nextObjectIdentityId = 1

function getNow() {
  return typeof performance !== 'undefined'
    ? performance.now()
    : Date.now()
}

function readStreamStats(md: MarkdownIt): StreamStatsLike | null {
  const stream = md.stream
  if (!stream || typeof stream.stats !== 'function')
    return null

  return stream.stats() as StreamStatsLike
}

function getIdentityKey(value: unknown) {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null)
    return ''

  const object = value as object
  let id = objectIdentityIds.get(object)
  if (!id) {
    id = nextObjectIdentityId++
    objectIdentityIds.set(object, id)
  }
  return String(id)
}

function stableParseKey(
  options: RendererParseOptions,
  md: MarkdownIt,
  customMarkdownIt: NodeRendererProps['customMarkdownIt'],
  config: { includeFinal?: boolean } = {},
) {
  const includeFinal = config.includeFinal !== false
  const key: Record<string, unknown> = {
    md: getIdentityKey(md),
    customMarkdownIt: getIdentityKey(customMarkdownIt),
    requireClosingStrong: options.requireClosingStrong === true,
    customHtmlTags: options.customHtmlTags ?? [],
    includeSourceMap: options.includeSourceMap === true,
    streamParse: options.streamParse ?? 'auto',
    validateLink: getIdentityKey(options.validateLink),
    preTransformTokens: getIdentityKey(options.preTransformTokens),
    postTransformTokens: getIdentityKey(options.postTransformTokens),
    postTransformNodes: getIdentityKey(options.postTransformNodes),
  }

  if (includeFinal)
    key.final = options.final === true

  return JSON.stringify(key)
}

function resetStreamParseCache(md: MarkdownIt) {
  md.stream?.reset?.()
}

function shouldFlushParseImmediately(previous: string, next: string) {
  if (!previous && next)
    return true

  if (next.length <= 80)
    return true

  if (next.length < previous.length || !next.startsWith(previous))
    return true

  const appended = next.slice(previous.length)
  if (!appended)
    return false

  if (endsWithTableDelimiterLine(next))
    return true

  // Setext heading underlines (`===`) and thematic break lines (`---`) are
  // structural boundaries: flushing here lets the previous line be re-rendered
  // as a heading (or the break appear) promptly, without reintroducing the
  // per-newline flush that bare trailing newlines would cause.
  if (endsWithSetextOrThematicBreakLine(next))
    return true

  if (appended.includes('\n\n')
    || /(?:^|\n)(?:#{1,6}\s|[-+*]\s+|\d+[.)]\s+|>\s*|`{3,}|~{3,})/.test(appended)
  ) {
    return true
  }

  // A bare trailing newline is intentionally NOT an immediate-flush trigger:
  // streaming chunks frequently end with a newline, and flushing here runs the
  // full parse synchronously inside the stream tick on every commit. Block
  // structure is still parsed promptly via the delimiter rules above and the
  // parse-coalesce timer (DEFAULT_PARSE_COALESCE_MS). Plain hard line breaks
  // (soft breaks inside a paragraph) therefore coalesce into the parse window
  // and can lag block rendering by up to parseCoalesceMs — an accepted
  // performance trade-off; the visible reveal is paced independently by the
  // smooth stream and the final DOM is unaffected.
  return false
}

function endsWithSetextOrThematicBreakLine(value: string) {
  return isSetextOrThematicBreakLine(getTrailingContentLine(value))
}

function isSetextOrThematicBreakLine(line: string) {
  return /^={3,}$/.test(line) || /^-{3,}$/.test(line)
}

function endsWithTableDelimiterLine(value: string) {
  return isTableDelimiterLine(getTrailingContentLine(value))
}

function getTrailingContentLine(value: string) {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 10)
    end -= 1

  const lineStart = value.lastIndexOf('\n', end - 1) + 1
  return value.slice(lineStart, end).trim()
}

function isTableDelimiterLine(line: string) {
  const cells = getTableLineCells(line)
  return cells.length >= 2 && cells.every((cell) => {
    const marker = cell.trim()
    return marker.length >= 1
      && marker.replace(/^:/, '').replace(/:$/, '').split('').every(char => char === '-')
  })
}

function getTableLineCells(line: string) {
  if (!line.includes('|'))
    return []

  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
}

function resolveParseCoalesceMs(props: Readonly<NodeRendererProps>) {
  const value = props.parseCoalesceMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : props.fade === true ? 0 : DEFAULT_PARSE_COALESCE_MS
}

function hashString(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function signatureString(value: unknown) {
  const text = String(value ?? '')
  return `${text.length}:${hashString(text)}`
}

function stableStringSignature(value: string) {
  return value.length <= MAX_SIGNATURE_STRING_CHARS
    ? signatureString(value)
    : `${value.length}:${hashString(value.slice(0, MAX_SIGNATURE_STRING_CHARS))}:truncated`
}

function stableValueSignature(
  value: unknown,
  seen = new WeakMap<object, string>(),
  depth = 0,
): string {
  if (value == null || typeof value === 'number' || typeof value === 'boolean')
    return String(value)
  if (typeof value === 'string')
    return `s:${stableStringSignature(value)}`
  if (typeof value === 'function')
    return `fn:${getIdentityKey(value)}`
  if (typeof value !== 'object')
    return typeof value

  const object = value as object
  const existing = seen.get(object)
  if (existing)
    return `cycle:${existing}`

  if (depth >= MAX_SIGNATURE_DEPTH)
    return `object:${getIdentityKey(object)}`

  const id = getIdentityKey(object)
  seen.set(object, id)

  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_SIGNATURE_ARRAY_ITEMS)
    return `a:${value.length}:${items
      .map(item => stableValueSignature(item, seen, depth + 1))
      .join(',')}`
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const sampledKeys = keys.slice(0, MAX_SIGNATURE_KEYS)
    return `o:${keys.length}:${sampledKeys
      .map(key => `${key}:${stableValueSignature(record[key], seen, depth + 1)}`)
      .join(';')}`
  }

  return typeof value
}

function isParsedNodeLike(value: unknown): value is ParsedNode {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { type?: unknown }).type === 'string'
    && typeof (value as { raw?: unknown }).raw === 'string'
}

function hasNodeType(value: unknown): value is ParsedNode {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { type?: unknown }).type === 'string'
}

function structuralFieldSignature(
  value: unknown,
  seen = new WeakMap<object, string>(),
  depth = 0,
): string {
  if (Array.isArray(value)) {
    return `a:${value.length}:${value
      .slice(0, MAX_SIGNATURE_ARRAY_ITEMS)
      .map(item => isParsedNodeLike(item) ? getParsedNodeSignature(item, seen, depth + 1) : structuralFieldSignature(item, seen, depth + 1))
      .join(',')}`
  }
  if (isParsedNodeLike(value))
    return getParsedNodeSignature(value, seen, depth)
  return stableValueSignature(value, seen, depth)
}

function buildPrimitiveFieldSignature(
  record: Record<string, unknown>,
  seen: WeakMap<object, string>,
  depth: number,
) {
  const keys = Object.keys(record).sort()
  let result = ''
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    if (
      key === 'children'
      || key === 'raw'
      || key === 'content'
      || key === 'code'
      || key === 'originalCode'
      || key === 'updatedCode'
    ) {
      continue
    }

    const value = record[key]
    let part = ''
    if (typeof value === 'string')
      part = `${key}=s:${signatureString(value)}`
    else if (typeof value === 'number' || typeof value === 'boolean' || value == null)
      part = `${key}=${String(value)}`
    else if (typeof value === 'function')
      part = `${key}=fn:${getIdentityKey(value)}`
    else if (STRUCTURAL_OBJECT_FIELDS.has(key) && (Array.isArray(value) || typeof value === 'object'))
      part = `${key}=${structuralFieldSignature(value, seen, depth + 1)}`
    else if (value && typeof value === 'object')
      part = `${key}=object:${getIdentityKey(value)}`

    if (part)
      result = result ? `${result};${part}` : part
  }
  return result
}

function buildTextFieldSignature(record: Record<string, unknown>) {
  let result = ''
  for (let i = 0; i < TEXT_SIGNATURE_FIELDS.length; i++) {
    const key = TEXT_SIGNATURE_FIELDS[i]!
    const value = record[key]
    if (typeof value === 'string') {
      const part = `${key}=s:${signatureString(value)}`
      result = result ? `${result};${part}` : part
    }
  }
  return result
}

function buildCheapNodeSignature(
  node: ParsedNode,
  seen: WeakMap<object, string>,
  depth: number,
) {
  const record = node as Record<string, unknown>
  const children = Array.isArray(record.children)
    ? record.children as ParsedNode[]
    : null
  const childCount = children ? children.length : 0
  let childSignature = ''
  if (children && childCount > 0) {
    const limit = Math.min(childCount, MAX_SIGNATURE_ARRAY_ITEMS)
    for (let i = 0; i < limit; i++) {
      const sig = getParsedNodeSignature(children[i]!, seen, depth + 1)
      childSignature = i === 0 ? sig : `${childSignature}|${sig}`
    }
  }

  return `${node.type}:${buildTextFieldSignature(record)}:${buildPrimitiveFieldSignature(record, seen, depth)}:${childCount}:${childSignature}`
}

function getParsedNodeSignature(
  node: ParsedNode,
  seen = new WeakMap<object, string>(),
  depth = 0,
) {
  const cached = nodeSignatureCache.get(node as object)
  if (cached)
    return cached

  const object = node as object
  const existing = seen.get(object)
  if (existing)
    return `node-cycle:${existing}`

  if (depth >= MAX_SIGNATURE_DEPTH)
    return `node:${node.type}:${getIdentityKey(object)}`

  const id = getIdentityKey(object)
  seen.set(object, id)

  const signature = buildCheapNodeSignature(node, seen, depth)
  nodeSignatureCache.set(object, signature)
  return signature
}

function isParsedNodeStable(previous: ParsedNode, next: ParsedNode) {
  return getParsedNodeSignature(previous) === getParsedNodeSignature(next)
}

function trackSignatureTiming<T>(
  metrics: ParsedNodeSignatureTimingMetrics,
  metricKey: 'stabilizeSignatureMs' | 'primeSignatureMs',
  callback: () => T,
) {
  const startedAt = getNow()
  const countKey = metricKey === 'stabilizeSignatureMs'
    ? 'stabilizeSignatureCallCount'
    : 'primeSignatureCallCount'
  try {
    return callback()
  }
  finally {
    metrics[metricKey] += getNow() - startedAt
    metrics[countKey] += 1
    metrics.signatureMs = metrics.stabilizeSignatureMs + metrics.primeSignatureMs
    metrics.signatureCallCount = metrics.stabilizeSignatureCallCount + metrics.primeSignatureCallCount
  }
}

function getParsedNodeSignatureWithTiming(
  node: ParsedNode,
  metrics: ParsedNodeSignatureTimingMetrics,
  metricKey: 'stabilizeSignatureMs' | 'primeSignatureMs',
) {
  return trackSignatureTiming(
    metrics,
    metricKey,
    () => getParsedNodeSignature(node),
  )
}

function isParsedNodeStableWithMetrics(
  previous: ParsedNode,
  next: ParsedNode,
  metrics: ParsedNodeSignatureTimingMetrics,
) {
  return getParsedNodeSignatureWithTiming(previous, metrics, 'stabilizeSignatureMs')
    === getParsedNodeSignatureWithTiming(next, metrics, 'stabilizeSignatureMs')
}

function getInitialStabilizeMetrics(nodeCount: number): ParsedNodeStabilizeMetrics {
  return {
    reusedNodeCount: 0,
    dirtyStartIndex: nodeCount > 0 ? 0 : -1,
    stablePrefixNodeCount: 0,
    dirtyTailNodeCount: nodeCount,
  }
}

function getDirtyTailNodeCount(
  dirtyStartIndex: number,
  nextNodes: ParsedNode[],
  previousNodes: ParsedNode[],
) {
  return dirtyStartIndex < 0
    ? 0
    : Math.max(nextNodes.length, previousNodes.length) - dirtyStartIndex
}

function createGlobalReferenceScanner(): GlobalReferenceScanner {
  let content = ''
  // 0: outside a label; 1: inside `[...]`; 2: after the closing `]`.
  let phase: 0 | 1 | 2 = 0
  let escaped = false
  let pendingDefinition = false
  let lineHasContent = false
  let previousWasCarriageReturn = false

  function reset() {
    content = ''
    phase = 0
    escaped = false
    pendingDefinition = false
    lineHasContent = false
    previousWasCarriageReturn = false
  }

  function scanRange(value: string, start: number, end: number) {
    let mayAffectGlobalReferences = false

    for (let index = start; index < end; index++) {
      const char = value.charCodeAt(index)

      if (char === 10 || char === 13) {
        const isCrLfContinuation = char === 10 && previousWasCarriageReturn
        previousWasCarriageReturn = char === 13
        escaped = false
        if (!isCrLfContinuation) {
          if (!lineHasContent) {
            pendingDefinition = false
            phase = 0
          }
          lineHasContent = false
        }
        continue
      }

      previousWasCarriageReturn = false
      const whitespace = char === 9 || char === 32
      if (!whitespace) {
        lineHasContent = true
        if (pendingDefinition)
          mayAffectGlobalReferences = true
      }

      if (!phase) {
        if (char === 91)
          phase = 1
        continue
      }

      if (phase === 1) {
        if (escaped) {
          escaped = false
          continue
        }
        if (char === 92) {
          escaped = true
          continue
        }
        if (char === 93)
          phase = 2
        continue
      }

      if (whitespace)
        continue
      if (char === 58) {
        mayAffectGlobalReferences = true
        pendingDefinition = true
        continue
      }

      phase = char === 91 ? 1 : 0
    }

    return mayAffectGlobalReferences
  }

  return (previous, next, knownPrefixExtension) => {
    if (
      !previous
      || next.length <= previous.length
      || !(knownPrefixExtension ?? isPrefixExtension(previous, next))
    ) {
      reset()
      return [true, 0]
    }

    let scannedChars = 0
    if (content !== previous) {
      reset()
      scanRange(previous, 0, previous.length)
      scannedChars = previous.length
    }

    const appendedLength = next.length - previous.length
    const mayAffectGlobalReferences = scanRange(next, previous.length, next.length)
    content = next
    return [mayAffectGlobalReferences, scannedChars + appendedLength]
  }
}

function hasRegisteredMarkdownPlugins(md: MarkdownIt) {
  return Number((md as unknown as Record<string, unknown>).__markstreamRegisteredPluginCount ?? 0) > 0
}

function parserRules(md: MarkdownIt) {
  return [md.core.ruler, md.block.ruler, md.inline.ruler, md.inline.ruler2].map(ruler => ruler.getRules(''))
}

function hasCustomParserExtensions(md: MarkdownIt) {
  return (md as unknown as Record<string, unknown>).__markstreamHasCustomParserExtensions === true
    || hasRegisteredMarkdownPlugins(md)
}

function compareCheapStringIfSafe(previous: string, next: string) {
  return previous.length === next.length && previous === next
}

function countOwnKeys(record: Record<string, unknown>): number {
  let count = 0
  for (const key in record) {
    if (hasOwn.call(record, key))
      count += 1
  }
  return count
}

function compareOptionalSourceMap(a: unknown, b: unknown): boolean | null {
  if (a === b)
    return true
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object')
    return false
  const aMap = a as Record<string, unknown>
  const bMap = b as Record<string, unknown>
  if (aMap.startLine !== bMap.startLine || aMap.endLine !== bMap.endLine)
    return false
  return countOwnKeys(aMap) === 2 && countOwnKeys(bMap) === 2
}

function compareAttrsIfSafe(a: unknown, b: unknown): boolean | null {
  if (a == null || b == null)
    return a === b
  // Guard against in-place mutation of a shared attrs object/array.
  if (a === b)
    return null
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length)
      return false
    for (let i = 0; i < a.length; i++) {
      const pairA = a[i]
      const pairB = b[i]
      if (!Array.isArray(pairA) || !Array.isArray(pairB) || pairA.length !== 2 || pairB.length !== 2)
        return null
      if (pairA[0] !== pairB[0] || pairA[1] !== pairB[1])
        return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(b)) {
    const aRec = a as Record<string, unknown>
    const bRec = b as Record<string, unknown>
    let aCount = 0
    for (const key in aRec) {
      if (!hasOwn.call(aRec, key))
        continue
      aCount += 1
      if (!hasOwn.call(bRec, key))
        return false
      const av = aRec[key]
      const bv = bRec[key]
      if (typeof av !== typeof bv)
        return false
      if (typeof av === 'string' || typeof av === 'boolean' || typeof av === 'number' || av == null) {
        if (!Object.is(av, bv))
          return false
      }
      else {
        return null
      }
    }
    return countOwnKeys(bRec) === aCount
  }
  return null
}

function compareNodeArrayIfSafe(
  previous: unknown,
  next: unknown,
  depth: number,
): boolean | null {
  if (!Array.isArray(previous) || !Array.isArray(next))
    return null
  const len = previous.length
  if (len !== next.length)
    return false
  for (let i = 0; i < len; i++) {
    const prevChild = previous[i]
    const nextChild = next[i]
    if (prevChild === nextChild)
      continue
    // Inline tokens the parser passes through, such as the `label_open` of a
    // task item, have no `raw`. The comparison below still checks every field.
    if (!hasNodeType(prevChild) || !hasNodeType(nextChild))
      return null
    const eq = compareCheapParsedNodesIfSafe(prevChild, nextChild, depth + 1)
    if (eq !== true)
      return eq
  }
  return true
}

function samePrimitiveField(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  key: string,
): number {
  const aHas = hasOwn.call(a, key)
  const bHas = hasOwn.call(b, key)
  if (aHas !== bHas)
    return -1
  if (!aHas)
    return 0
  const av = a[key]
  const bv = b[key]
  if (typeof av !== typeof bv)
    return -1
  if (typeof av === 'string')
    return compareCheapStringIfSafe(av, bv as string) ? 1 : -1
  if (typeof av === 'number' || typeof av === 'boolean' || av == null)
    return Object.is(av, bv) ? 1 : -1
  return -2
}

function sameNodeArrayField(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  key: string,
  depth: number,
): number {
  const aHas = hasOwn.call(a, key)
  const bHas = hasOwn.call(b, key)
  if (aHas !== bHas)
    return -1
  if (!aHas)
    return 0
  const eq = compareNodeArrayIfSafe(a[key], b[key], depth)
  if (eq === true)
    return 1
  return eq === false ? -1 : -2
}

function sameSingleNodeField(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  key: string,
  depth: number,
): number {
  const aHas = hasOwn.call(a, key)
  const bHas = hasOwn.call(b, key)
  if (aHas !== bHas)
    return -1
  if (!aHas)
    return 0
  const av = a[key]
  const bv = b[key]
  if (av === bv)
    return 1
  if (!isParsedNodeLike(av) || !isParsedNodeLike(bv))
    return -2
  const eq = compareCheapParsedNodesIfSafe(av, bv, depth + 1)
  if (eq === true)
    return 1
  return eq === false ? -1 : -2
}

function sameSourceMapField(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): number {
  const aHas = hasOwn.call(a, 'sourceMap')
  const bHas = hasOwn.call(b, 'sourceMap')
  if (aHas !== bHas)
    return -1
  if (!aHas)
    return 0
  const eq = compareOptionalSourceMap(a.sourceMap, b.sourceMap)
  if (eq === true)
    return 1
  return eq === false ? -1 : -2
}

function sameAttrsField(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): number {
  const aHas = hasOwn.call(a, 'attrs')
  const bHas = hasOwn.call(b, 'attrs')
  if (aHas !== bHas)
    return -1
  if (!aHas)
    return 0
  const eq = compareAttrsIfSafe(a.attrs, b.attrs)
  if (eq === true)
    return 1
  return eq === false ? -1 : -2
}

function compareGenericCheapNodes(
  previousRecord: Record<string, unknown>,
  nextRecord: Record<string, unknown>,
  depth: number,
): boolean | null {
  let prevCount = 0
  for (const key in previousRecord) {
    if (!hasOwn.call(previousRecord, key))
      continue
    prevCount += 1
    if (key === 'type')
      continue
    if (!hasOwn.call(nextRecord, key))
      return false

    const prevVal = previousRecord[key]
    const nextVal = nextRecord[key]
    if (key === 'children' && (prevVal !== null || nextVal !== null)) {
      const childEq = compareNodeArrayIfSafe(prevVal, nextVal, depth)
      if (childEq !== true)
        return childEq
      continue
    }
    if (key === 'sourceMap') {
      const smEq = compareOptionalSourceMap(prevVal, nextVal)
      if (smEq !== true)
        return smEq
      continue
    }
    if (key === 'attrs') {
      const attrsEq = compareAttrsIfSafe(prevVal, nextVal)
      if (attrsEq !== true)
        return attrsEq
      continue
    }
    if (prevVal === nextVal) {
      // Do not short-circuit shared mutable object fields (e.g. custom `data`).
      if (prevVal !== null && typeof prevVal === 'object')
        return null
      continue
    }
    if (typeof prevVal !== typeof nextVal)
      return false
    if (typeof prevVal === 'string') {
      if (!compareCheapStringIfSafe(prevVal, nextVal as string))
        return false
      continue
    }
    if (typeof prevVal === 'number' || typeof prevVal === 'boolean' || prevVal == null) {
      if (!Object.is(prevVal, nextVal))
        return false
      continue
    }
    return null
  }

  return countOwnKeys(nextRecord) === prevCount
}

function compareCheapParsedNodesIfSafe(
  previous: ParsedNode,
  next: ParsedNode,
  depth = 0,
): boolean | null {
  if (previous === next)
    return true

  if (depth >= MAX_CHEAP_NODE_KEY_DEPTH)
    return null

  const type = previous.type
  if (type !== next.type)
    return false

  const a = previous as Record<string, unknown>
  const b = next as Record<string, unknown>
  let matched = 1 // 'type'
  let r: number

  switch (type) {
    case 'text': {
      if (a.content !== b.content || a.raw !== b.raw)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'content')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'center')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'paragraph': {
      if (a.raw !== b.raw || a.maybeCheckbox !== b.maybeCheckbox || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'maybeCheckbox')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'list_item':
    case 'blockquote':
    case 'strong':
    case 'emphasis':
    case 'strikethrough':
    case 'highlight':
    case 'insert':
    case 'subscript':
    case 'superscript': {
      if (a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'heading': {
      if (a.level !== b.level || a.raw !== b.raw || a.text !== b.text || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'level')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'text')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameAttrsField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'list': {
      if (a.ordered !== b.ordered || a.start !== b.start || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'ordered')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'start')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'items', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'code_block': {
      if (
        a.language !== b.language
        || a.code !== b.code
        || a.raw !== b.raw
        || a.loading !== b.loading
        || a.diff !== b.diff
        || a.startLine !== b.startLine
        || a.endLine !== b.endLine
        || a.originalCode !== b.originalCode
        || a.updatedCode !== b.updatedCode
      ) {
        return false
      }
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'language')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'code')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'startLine')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'endLine')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'diff')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'originalCode')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'updatedCode')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'inline_code': {
      if (a.code !== b.code || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'code')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'link': {
      if (
        a.href !== b.href
        || a.title !== b.title
        || a.text !== b.text
        || a.raw !== b.raw
        || a.markup !== b.markup
        || a.loading !== b.loading
      ) {
        return false
      }
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'href')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'title')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'text')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'markup')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameAttrsField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'table': {
      if (a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSingleNodeField(a, b, 'header', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'rows', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'table_row': {
      if (a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'cells', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'table_cell': {
      if (a.header !== b.header || a.align !== b.align || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'header')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'align')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'html_block': {
      if (a.tag !== b.tag || a.content !== b.content || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'tag')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'content')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameAttrsField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'html_inline': {
      if (
        a.tag !== b.tag
        || a.content !== b.content
        || a.raw !== b.raw
        || a.autoClosed !== b.autoClosed
        || a.loading !== b.loading
      ) {
        return false
      }
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'tag')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'content')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'autoClosed')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'math_inline':
    case 'math_block': {
      if (a.content !== b.content || a.raw !== b.raw || a.markup !== b.markup || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'content')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'markup')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'image': {
      if (a.src !== b.src || a.alt !== b.alt || a.title !== b.title || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'src')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'alt')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'title')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'hardbreak':
    case 'thematic_break': {
      if (a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'checkbox':
    case 'checkbox_input': {
      if (a.checked !== b.checked || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'checked')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'emoji': {
      if (a.name !== b.name || a.markup !== b.markup || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'name')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'markup')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'reference':
    case 'footnote_reference':
    case 'footnote_anchor': {
      if (a.id !== b.id || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'id')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'footnote': {
      if (a.id !== b.id || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'id')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'admonition': {
      if (a.kind !== b.kind || a.title !== b.title || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'kind')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'title')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'vmr_container': {
      if (a.name !== b.name || a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'name')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameAttrsField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'children', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'definition_list': {
      if (a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'items', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    case 'definition_item': {
      if (a.raw !== b.raw || a.loading !== b.loading)
        return false
      if ((r = samePrimitiveField(a, b, 'raw')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = samePrimitiveField(a, b, 'loading')) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameSourceMapField(a, b)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'term', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if ((r = sameNodeArrayField(a, b, 'definition', depth)) < 0)
        return r === -1 ? false : null
      matched += r
      if (countOwnKeys(a) === matched && countOwnKeys(b) === matched)
        return true
      return compareGenericCheapNodes(a, b, depth)
    }

    default:
      return compareGenericCheapNodes(a, b, depth)
  }
}

function reuseDescendantArray(previousChildren: unknown, nextChildren: unknown, depth: number) {
  if (!Array.isArray(previousChildren) || !Array.isArray(nextChildren))
    return

  const limit = Math.min(previousChildren.length, nextChildren.length)
  for (let index = 0; index < limit; index++) {
    const previousChild = previousChildren[index]
    const nextChild = nextChildren[index]
    if (previousChild === nextChild || !isParsedNodeLike(previousChild) || !isParsedNodeLike(nextChild))
      continue
    if (compareCheapParsedNodesIfSafe(previousChild, nextChild) === true)
      nextChildren[index] = previousChild
    else
      reuseParsedDescendants(previousChild, nextChild, depth + 1)
  }
}

function reuseParsedDescendants(previous: ParsedNode, next: ParsedNode, depth = 0) {
  if (previous === next || previous.type !== next.type || depth >= MAX_SIGNATURE_DEPTH)
    return

  switch (previous.type) {
    case 'text':
    case 'inline_code':
    case 'code_block':
    case 'math_inline':
    case 'math_block':
    case 'image':
    case 'hardbreak':
    case 'thematic_break':
    case 'checkbox':
    case 'checkbox_input':
    case 'emoji':
    case 'reference':
    case 'footnote_reference':
    case 'footnote_anchor':
      return
    case 'list':
      reuseDescendantArray((previous as Record<string, unknown>).items, (next as Record<string, unknown>).items, depth)
      return
    case 'table':
      reuseDescendantArray((previous as Record<string, unknown>).rows, (next as Record<string, unknown>).rows, depth)
      return
    case 'table_row':
      reuseDescendantArray((previous as Record<string, unknown>).cells, (next as Record<string, unknown>).cells, depth)
      return
    case 'paragraph':
    case 'heading':
    case 'list_item':
    case 'blockquote':
    case 'table_cell':
    case 'strong':
    case 'emphasis':
    case 'strikethrough':
    case 'highlight':
    case 'insert':
    case 'subscript':
    case 'superscript':
    case 'link':
    case 'html_block':
    case 'html_inline':
    case 'footnote':
    case 'admonition':
    case 'vmr_container':
      reuseDescendantArray((previous as Record<string, unknown>).children, (next as Record<string, unknown>).children, depth)
      return
    default: {
      const previousRecord = previous as Record<string, unknown>
      const nextRecord = next as Record<string, unknown>
      reuseDescendantArray(previousRecord.children, nextRecord.children, depth)
      reuseDescendantArray(previousRecord.items, nextRecord.items, depth)
      reuseDescendantArray(previousRecord.rows, nextRecord.rows, depth)
      reuseDescendantArray(previousRecord.cells, nextRecord.cells, depth)
    }
  }
}

function areTopLevelNodesStable(
  previous: ParsedNode | undefined,
  next: ParsedNode | undefined,
  isCustomBoundaryNode?: (node: ParsedNode) => boolean,
) {
  if (!previous || !next)
    return false
  const customBoundary = isCustomBoundaryNode
    ? (isCustomBoundaryNode(previous) || isCustomBoundaryNode(next))
    : false
  if (previous === next)
    return !customBoundary
  if (previous.type !== next.type)
    return false

  const cheapResult = compareCheapParsedNodesIfSafe(previous, next)
  if (cheapResult != null)
    return cheapResult

  if (customBoundary)
    return false

  return isParsedNodeStable(previous, next)
}

function areTopLevelNodesStableWithMetrics(
  previous: ParsedNode | undefined,
  next: ParsedNode | undefined,
  signatureTiming: ParsedNodeSignatureTimingMetrics,
  isCustomBoundaryNode?: (node: ParsedNode) => boolean,
) {
  if (!previous || !next)
    return false
  const customBoundary = isCustomBoundaryNode
    ? (isCustomBoundaryNode(previous) || isCustomBoundaryNode(next))
    : false
  if (previous === next)
    return !customBoundary
  if (previous.type !== next.type)
    return false

  let cheapResult: boolean | null = null
  trackSignatureTiming(
    signatureTiming,
    'stabilizeSignatureMs',
    () => {
      cheapResult = compareCheapParsedNodesIfSafe(previous, next)
    },
  )

  if (cheapResult != null)
    return cheapResult

  if (customBoundary)
    return false

  return isParsedNodeStableWithMetrics(previous, next, signatureTiming)
}

function findDirtyStartIndex(
  nextNodes: ParsedNode[],
  previousNodes: ParsedNode[],
  options: ParsedNodeStabilizeOptions,
) {
  const limit = Math.min(nextNodes.length, previousNodes.length)
  const startIndex = Math.min(limit, Math.max(0, options.scanStartIndex ?? 0))

  for (let index = startIndex; index < limit; index++) {
    const previous = previousNodes[index]
    const next = nextNodes[index]

    if (!areTopLevelNodesStable(previous, next, options.isCustomBoundaryNode))
      return index
  }

  return nextNodes.length === previousNodes.length ? -1 : limit
}

function findDirtyStartIndexWithMetrics(
  nextNodes: ParsedNode[],
  previousNodes: ParsedNode[],
  signatureTiming: ParsedNodeSignatureTimingMetrics,
  options: ParsedNodeStabilizeOptions,
) {
  const limit = Math.min(nextNodes.length, previousNodes.length)
  const startIndex = Math.min(limit, Math.max(0, options.scanStartIndex ?? 0))

  for (let index = startIndex; index < limit; index++) {
    const previous = previousNodes[index]
    const next = nextNodes[index]

    if (!areTopLevelNodesStableWithMetrics(previous, next, signatureTiming, options.isCustomBoundaryNode))
      return index
  }

  return nextNodes.length === previousNodes.length ? -1 : limit
}

function stabilizeChunkPatch(
  previousNodes: ParsedNode[],
  patch: ChunkPatch,
  reuseDirtyTail: boolean,
): ParsedNodeStabilizeResult {
  const { start, nodes } = patch
  const nextLength = start + nodes.length
  const limit = Math.min(previousNodes.length, nextLength)
  let dirty = start
  for (; dirty < limit; dirty++) {
    const previous = previousNodes[dirty]!
    const next = nodes[dirty - start]!
    reuseParsedDescendants(previous, next)
    if (!areTopLevelNodesStable(previous, next))
      break
  }

  if (dirty === limit && nextLength === previousNodes.length) {
    return {
      nodes: previousNodes,
      metrics: {
        reusedNodeCount: nextLength,
        dirtyStartIndex: -1,
        stablePrefixNodeCount: nextLength,
        dirtyTailNodeCount: 0,
      },
    }
  }

  const nextNodes = previousNodes.slice(0, dirty)
  let reusedNodeCount = dirty
  for (let i = dirty; i < nextLength; i++) {
    const previous = previousNodes[i]
    const next = nodes[i - start]!
    if (previous && i !== dirty)
      reuseParsedDescendants(previous, next)
    if (previous && reuseDirtyTail && areTopLevelNodesStable(previous, next)) {
      nextNodes.push(previous)
      reusedNodeCount++
    }
    else {
      nextNodes.push(next)
    }
  }

  return {
    nodes: nextNodes,
    metrics: {
      reusedNodeCount,
      dirtyStartIndex: dirty,
      stablePrefixNodeCount: dirty,
      dirtyTailNodeCount: getDirtyTailNodeCount(dirty, nextNodes, previousNodes),
    },
  }
}

function stabilizeParsedNodes(
  nextNodes: ParsedNode[],
  previousNodes: ParsedNode[],
  options: ParsedNodeStabilizeOptions = {},
): ParsedNodeStabilizeResult {
  if (!previousNodes.length) {
    return {
      nodes: nextNodes,
      metrics: getInitialStabilizeMetrics(nextNodes.length),
    }
  }

  const reuseDirtyTail = options.reuseDirtyTail !== false
  const dirtyStartIndex = findDirtyStartIndex(nextNodes, previousNodes, options)

  if (dirtyStartIndex < 0) {
    return {
      nodes: previousNodes,
      metrics: {
        reusedNodeCount: nextNodes.length,
        dirtyStartIndex,
        stablePrefixNodeCount: nextNodes.length,
        dirtyTailNodeCount: 0,
      },
    }
  }

  const stableNodes = nextNodes.slice()
  let reusedNodeCount = dirtyStartIndex

  for (let index = 0; index < dirtyStartIndex; index++)
    stableNodes[index] = previousNodes[index]!

  if (reuseDirtyTail) {
    for (let index = dirtyStartIndex + 1; index < nextNodes.length; index++) {
      const previous = previousNodes[index]
      const next = nextNodes[index]

      if (
        previous
        && areTopLevelNodesStable(previous, next, options.isCustomBoundaryNode)
      ) {
        stableNodes[index] = previous
        reusedNodeCount += 1
      }
    }
  }

  return {
    nodes: stableNodes,
    metrics: {
      reusedNodeCount,
      dirtyStartIndex,
      stablePrefixNodeCount: dirtyStartIndex,
      dirtyTailNodeCount: getDirtyTailNodeCount(dirtyStartIndex, nextNodes, previousNodes),
    },
  }
}

function stabilizeParsedNodesWithMetrics(
  nextNodes: ParsedNode[],
  previousNodes: ParsedNode[],
  signatureTiming: ParsedNodeSignatureTimingMetrics,
  options: ParsedNodeStabilizeOptions = {},
): ParsedNodeStabilizeResult {
  if (!previousNodes.length) {
    return {
      nodes: nextNodes,
      metrics: getInitialStabilizeMetrics(nextNodes.length),
    }
  }

  const reuseDirtyTail = options.reuseDirtyTail !== false
  const dirtyStartIndex = findDirtyStartIndexWithMetrics(nextNodes, previousNodes, signatureTiming, options)

  if (dirtyStartIndex < 0) {
    return {
      nodes: previousNodes,
      metrics: {
        reusedNodeCount: nextNodes.length,
        dirtyStartIndex,
        stablePrefixNodeCount: nextNodes.length,
        dirtyTailNodeCount: 0,
      },
    }
  }

  const stableNodes = nextNodes.slice()
  let reusedNodeCount = dirtyStartIndex

  for (let index = 0; index < dirtyStartIndex; index++)
    stableNodes[index] = previousNodes[index]!

  if (reuseDirtyTail) {
    for (let index = dirtyStartIndex + 1; index < nextNodes.length; index++) {
      const previous = previousNodes[index]
      const next = nextNodes[index]

      if (
        previous
        && areTopLevelNodesStableWithMetrics(previous, next, signatureTiming, options.isCustomBoundaryNode)
      ) {
        stableNodes[index] = previous
        reusedNodeCount += 1
      }
    }
  }

  return {
    nodes: stableNodes,
    metrics: {
      reusedNodeCount,
      dirtyStartIndex,
      stablePrefixNodeCount: dirtyStartIndex,
      dirtyTailNodeCount: getDirtyTailNodeCount(dirtyStartIndex, nextNodes, previousNodes),
    },
  }
}

function primeParsedNodeSignatures(
  nodes: ParsedNode[],
  startIndex = 0,
  skipNode?: (node: ParsedNode) => boolean,
) {
  for (let index = Math.max(0, startIndex); index < nodes.length; index++) {
    const node = nodes[index]!
    if (skipNode && skipNode(node))
      continue
    getParsedNodeSignature(node)
  }
}

function primeParsedNodeSignaturesWithMetrics(
  nodes: ParsedNode[],
  signatureTiming: ParsedNodeSignatureTimingMetrics,
  startIndex = 0,
  skipNode?: (node: ParsedNode) => boolean,
) {
  for (let index = Math.max(0, startIndex); index < nodes.length; index++) {
    const node = nodes[index]!
    if (skipNode && skipNode(node))
      continue
    trackSignatureTiming(
      signatureTiming,
      'primeSignatureMs',
      () => getParsedNodeSignature(node),
    )
  }
}

function getStreamStatsDelta(current: StreamStatsLike, previous: StreamStatsLike | null) {
  const delta: Record<string, number> = {}

  for (const key of STREAM_STAT_COUNTER_KEYS) {
    const currentValue = current[key]
    const previousValue = previous?.[key]
    if (typeof currentValue === 'number')
      delta[key] = currentValue - (typeof previousValue === 'number' ? previousValue : 0)
  }

  return delta
}

export function useMarkdownParsing(
  props: Readonly<NodeRendererProps>,
  options: MarkdownParsingOptions,
  createChunkParser?: CreateChunkParser,
): MarkdownParsingState {
  let defaultMd: MarkdownIt | null = null
  let defaultRules: ReturnType<typeof parserRules>
  function getDefaultMd() {
    if (!defaultMd) {
      defaultMd = getMarkdown(options.instanceMsgId)
      defaultRules = parserRules(defaultMd)
    }
    return defaultMd
  }
  const customTagCache = new Map<string, MarkdownIt>()
  const smoothStreamingEnabled = options.smoothStreamingEnabled ?? computed(() => false)
  const contentToParse = ref(options.renderContent.value)
  let chunkSession: { md: MarkdownIt, source: string, parser: ReturnType<CreateChunkParser> } | undefined
  function discardChunkSession() {
    if (chunkSession)
      resetStreamParseCache(chunkSession.md)
    chunkSession = undefined
  }
  const externalFrameCoalesced = getCurrentInstance()
    ? inject<ExternalFrameCoalesceBridge | undefined>('markstreamExternalFrameCoalesced', undefined)
    : undefined
  const frameCoalescingEnabled = options.frameCoalescing !== undefined
    ? options.frameCoalescing
    : (!isTestEnvironment() && !(externalFrameCoalesced?.isActive() === true))
  let previousParsedNodes: ParsedNode[] = []
  let previousRawParserNodes: ParsedNode[] = []
  let previousCustomBoundaryIndices: number[] = []
  let previousParserCacheSemanticKey = ''
  let previousNodeReuseSemanticKey = ''
  let previousContent = ''
  let previousExternalNodeMutationBoundary = false
  let previousCustomComponentsReuseKey = ''
  let customComponentBoundaryCache = new WeakMap<object, boolean>()
  const scanGlobalReferenceAppend = createGlobalReferenceScanner()
  let parseCoalesceTimer: ReturnType<typeof setTimeout> | undefined
  let parseRafId: number | null = null
  let hasPendingFrameContent = false
  let parseCommitCount = 0
  let parseCoalescedCount = 0
  let lastParseFlushAt = getNow()
  let parsedNodesDirtyStartIndexValue = -1
  let parsedNodesRevisionCount = 0
  let lastCommitWasPrefixAppend = false

  function resetParsedNodeHistory() {
    previousParsedNodes = []
    previousRawParserNodes = []
    previousCustomBoundaryIndices = []
    previousContent = ''
  }

  function commitParsedNodesDirtyStartIndex(dirtyStartIndex: number) {
    parsedNodesDirtyStartIndexValue = Number.isInteger(dirtyStartIndex)
      ? dirtyStartIndex
      : 0
    parsedNodesRevisionCount += 1
  }

  function clearParseCoalesceTimer() {
    if (!parseCoalesceTimer)
      return

    clearTimeout(parseCoalesceTimer)
    parseCoalesceTimer = undefined
  }

  function clearParseFrame() {
    if (parseRafId !== null) {
      cancelScheduledAnimationFrame(parseRafId)
      parseRafId = null
    }
    hasPendingFrameContent = false
  }

  function armParseFrame() {
    if (parseRafId !== null)
      return
    const id = scheduleAnimationFrame(onParseFrame)
    if (id !== null)
      parseRafId = id
  }

  function onParseFrame() {
    parseRafId = null
    if (!hasPendingFrameContent)
      return
    hasPendingFrameContent = false
    const nextContent = options.renderContent.value
    if (contentToParse.value !== nextContent) {
      contentToParse.value = nextContent
      lastParseFlushAt = getNow()
    }
    // Keep steady-state bursts locked to 1 commit/vsync; if no further burst
    // arrives before the next frame, onParseFrame sees !hasPendingFrameContent
    // and returns cleanly to idle with zero spinning timers.
    if (options.effectiveFinal.value !== true && contentToParse.value)
      armParseFrame()
  }

  function flushParseContent() {
    clearParseCoalesceTimer()
    clearParseFrame()
    const nextContent = options.renderContent.value
    if (contentToParse.value !== nextContent)
      contentToParse.value = nextContent
    lastParseFlushAt = getNow()
  }

  function scheduleParseContentFlush() {
    parseCoalescedCount += 1

    if (parseCoalesceTimer)
      return

    const delay = Math.max(0, resolveParseCoalesceMs(props) - (getNow() - lastParseFlushAt))
    if (delay <= 0) {
      flushParseContent()
      return
    }

    parseCoalesceTimer = setTimeout(flushParseContent, delay)
  }

  function handleParseContentSync(
    nextContent: string,
    final: boolean | undefined,
    smoothEnabled: boolean,
  ) {
    if (contentToParse.value === nextContent) {
      if (final) {
        clearParseCoalesceTimer()
        clearParseFrame()
      }
      else {
        hasPendingFrameContent = false
      }
      return
    }

    if (final || !nextContent) {
      flushParseContent()
      return
    }

    if (!smoothEnabled) {
      if (!frameCoalescingEnabled) {
        flushParseContent()
        return
      }

      const current = contentToParse.value
      // Avoid charCodeAt / startsWith on V8 ConsStrings during intra-frame bursts:
      // touching characters flattens the growing string on every macrotask.
      if (
        parseRafId !== null
        && current.length > 0
        && nextContent.length > current.length
      ) {
        hasPendingFrameContent = true
        parseCoalescedCount += 1
        return
      }

      flushParseContent()
      armParseFrame()
      return
    }

    clearParseFrame()
    if (shouldFlushParseImmediately(contentToParse.value, nextContent)) {
      flushParseContent()
      return
    }

    scheduleParseContentFlush()
  }

  // Dedicated single-source watcher on renderContent avoids allocating a
  // 3-element tuple array synchronously on every streaming token chunk.
  watch(
    options.renderContent,
    (nextContent) => {
      const final = options.effectiveFinal.value
      const smoothEnabled = smoothStreamingEnabled.value
      if (
        !final
        && !smoothEnabled
        && frameCoalescingEnabled
        && parseRafId !== null
      ) {
        const current = contentToParse.value
        if (current.length > 0 && nextContent.length > current.length) {
          hasPendingFrameContent = true
          parseCoalescedCount += 1
          return
        }
      }
      handleParseContentSync(nextContent, final, smoothEnabled)
    },
    { flush: 'sync', immediate: true },
  )

  // Handles final / smoothStreamingEnabled transitions when renderContent
  // itself did not change on that tick (e.g. final becomes true after last chunk).
  watch(
    [options.effectiveFinal, smoothStreamingEnabled],
    ([final, smoothEnabled]) => {
      handleParseContentSync(options.renderContent.value, final, smoothEnabled)
    },
    { flush: 'sync' },
  )

  onScopeDispose(() => {
    clearParseCoalesceTimer()
    clearParseFrame()
    discardChunkSession()
    if (defaultMd) {
      resetStreamParseCache(defaultMd)
      defaultMd = null
    }
    for (const md of customTagCache.values())
      resetStreamParseCache(md)
    customTagCache.clear()
    resetParsedNodeHistory()
    lastCommitWasPrefixAppend = false
    customComponentBoundaryCache = new WeakMap<object, boolean>()
  })

  const effectiveCustomHtmlTags = computed(() => {
    return mergeCustomHtmlTags(
      props.customHtmlTags,
      props.parseOptions?.customHtmlTags,
      getAutoCustomHtmlTags(options.customComponentsMap?.value ?? {}),
    )
  })

  const mdBase = computed(() => {
    const { key, tags } = resolveCustomHtmlTags(effectiveCustomHtmlTags.value)

    if (!key)
      return getDefaultMd()

    const cached = customTagCache.get(key)

    if (cached) {
      customTagCache.delete(key)
      customTagCache.set(key, cached)
      return cached
    }

    const md = getMarkdown(options.instanceMsgId, {
      customHtmlTags: tags,
    })

    if (customTagCache.size >= MAX_CUSTOM_TAG_MD_CACHE) {
      const oldestKey = customTagCache.keys().next().value
      if (oldestKey !== undefined) {
        const evicted = customTagCache.get(oldestKey)
        customTagCache.delete(oldestKey)
        if (evicted)
          resetStreamParseCache(evicted)
      }
    }

    customTagCache.set(key, md)

    return md
  })

  const mdInstance = computed(() => {
    const base = mdBase.value

    if (!props.customMarkdownIt)
      return base

    const customized = props.customMarkdownIt(base)
    ;(base as unknown as Record<string, unknown>).__markstreamHasCustomParserExtensions = true
    ;(customized as unknown as Record<string, unknown>).__markstreamHasCustomParserExtensions = true
    return customized
  })

  const mergedParseOptions = computed(() => {
    const base = (props.parseOptions ?? {}) as RendererParseOptions
    const resolvedFinal = options.effectiveFinal.value
    const customHtmlTags = effectiveCustomHtmlTags.value

    const hasFinal = resolvedFinal != null
    const hasCustom = customHtmlTags.length > 0

    if (!hasFinal && !hasCustom && base.streamParse != null)
      return base

    return {
      ...base,
      // Keep renderer content parses on the stream parser by default. Final
      // transitions reset parser cache without invalidating unchanged node reuse.
      streamParse: base.streamParse ?? true,
      ...(hasFinal ? { final: resolvedFinal } : {}),
      ...(hasCustom ? { customHtmlTags } : {}),
    } as RendererParseOptions
  })

  const effectiveCustomHtmlTagsSet = computed(() => {
    return new Set(
      effectiveCustomHtmlTags.value
        .map(tag => String(tag).trim().toLowerCase())
        .filter(Boolean),
    )
  })

  const parserCacheSemanticKey = computed(() => stableParseKey(
    mergedParseOptions.value,
    mdInstance.value,
    props.customMarkdownIt,
    { includeFinal: true },
  ))

  const nodeReuseSemanticKey = computed(() => stableParseKey(
    mergedParseOptions.value,
    mdInstance.value,
    props.customMarkdownIt,
    { includeFinal: false },
  ))

  watch(
    [parserCacheSemanticKey, nodeReuseSemanticKey],
    ([currentParserCacheKey, currentNodeReuseKey], [previousParserCacheKey, previousNodeReuseKey]) => {
      if (!previousParserCacheKey)
        return

      if (
        currentParserCacheKey === previousParserCacheKey
        && currentNodeReuseKey === previousNodeReuseKey
      ) {
        return
      }

      flushParseContent()

      if (currentNodeReuseKey !== previousNodeReuseKey)
        resetParsedNodeHistory()
    },
    { flush: 'sync' },
  )

  const parsedNodes = computed<ParsedNode[]>(() => {
    if (props.nodes?.length) {
      discardChunkSession()
      resetParsedNodeHistory()
      lastCommitWasPrefixAppend = false
      commitParsedNodesDirtyStartIndex(0)
      return markRaw((props.nodes as unknown as ParsedNode[]).slice())
    }

    const content = contentToParse.value

    if (!content) {
      discardChunkSession()
      resetParsedNodeHistory()
      lastCommitWasPrefixAppend = false
      commitParsedNodesDirtyStartIndex(-1)
      return []
    }

    const collectPerformanceMetrics = options.debugPerformanceEnabled.value
    const parseStart = collectPerformanceMetrics
      ? getNow()
      : 0
    const md = mdInstance.value
    const currentParserCacheSemanticKey = parserCacheSemanticKey.value
    const currentNodeReuseSemanticKey = nodeReuseSemanticKey.value

    if (
      previousParserCacheSemanticKey
      && currentParserCacheSemanticKey !== previousParserCacheSemanticKey
      && currentNodeReuseSemanticKey !== previousNodeReuseSemanticKey
    ) {
      if (chunkSession?.md === md)
        discardChunkSession()
      else
        resetStreamParseCache(md)
    }

    if (
      previousNodeReuseSemanticKey
      && currentNodeReuseSemanticKey !== previousNodeReuseSemanticKey
    ) {
      resetParsedNodeHistory()
    }

    const customComponents = options.customComponentsMap?.value ?? {}
    const customComponentsReuseKey = getCachedCustomComponentsReuseKey(customComponents)
    if (
      previousCustomComponentsReuseKey
      && customComponentsReuseKey !== previousCustomComponentsReuseKey
    ) {
      resetParsedNodeHistory()
      customComponentBoundaryCache = new WeakMap<object, boolean>()
    }
    const hasCustomComponents = Object.keys(customComponents).length > 0
    const hasExternalNodeMutationBoundary = typeof mergedParseOptions.value.postTransformNodes === 'function'
    if (hasExternalNodeMutationBoundary !== previousExternalNodeMutationBoundary)
      resetParsedNodeHistory()

    // Deduplicate prefix-extension check once per commit and share with
    // chunkSession and scanGlobalReferenceAppend.
    const contentExtendsPrevious = previousContent.length > 0
      && isPrefixExtension(previousContent, content)
    const canReuseParsedNodes = !hasExternalNodeMutationBoundary
      && previousParsedNodes.length > 0
      && contentExtendsPrevious
      && currentNodeReuseSemanticKey === previousNodeReuseSemanticKey

    const streamStatsBefore = collectPerformanceMetrics
      ? readStreamStats(md)
      : null

    const parserTiming: ParserTimingMetrics | undefined = collectPerformanceMetrics
      ? {}
      : undefined
    const parserHasCustomExtensions = hasCustomParserExtensions(md)
      || (md === defaultMd && parserRules(md).some((rules, i) => rules !== defaultRules[i]))
    // Custom-boundary nodes are isolated via deep clone before exposure, so the
    // parser's internal structured-stream cache can never be polluted by caller
    // mutations and remains enabled even when customComponents are registered.
    const reuseStableTopLevelNodes = !parserHasCustomExtensions
      && !hasExternalNodeMutationBoundary
    const parseOptionsForCall = {
      ...mergedParseOptions.value,
      reuseStableTopLevelNodes,
      ...(parserTiming ? { parserMetrics: parserTiming } : {}),
    } as RendererParseOptions & {
      reuseStableTopLevelNodes: boolean
      parserMetrics?: ParserTimingMetrics
    }

    const chunkSourceMatches = !chunkSession
      || (chunkSession.source === previousContent
        ? contentExtendsPrevious
        : isPrefixExtension(chunkSession.source, content))
    const defaultStream = parseOptionsForCall.final !== true
      && parseOptionsForCall.streamParse === true
      && !props.customMarkdownIt
      && !parserHasCustomExtensions
      && !hasCustomComponents
      && reuseStableTopLevelNodes
      && !collectPerformanceMetrics
      && Object.keys(mergedParseOptions.value).every(key => key === 'streamParse' || key === 'final')

    const extendedParagraph = defaultStream && !createChunkParser && canReuseParsedNodes
      && currentParserCacheSemanticKey === previousParserCacheSemanticKey
      ? extendParagraph(previousParsedNodes, previousContent, content)
      : undefined

    let patch: ChunkPatch | undefined
    let nextParsed: ParsedNode[]
    let rawParserReusePrefix = 0
    if (extendedParagraph) {
      nextParsed = [extendedParagraph]
    }
    else if (createChunkParser && defaultStream && chunkSourceMatches) {
      // The patch is relative to the last snapshot this session published to Vue.
      if (!canReuseParsedNodes || chunkSession?.source !== previousContent || chunkSession.md !== md)
        discardChunkSession()
      if (!chunkSession) {
        resetStreamParseCache(md)
        chunkSession = { md, source: '', parser: createChunkParser(md) }
      }
      patch = chunkSession.parser.append(content.slice(chunkSession.source.length))
      chunkSession.source = content
      nextParsed = patch.nodes
    }
    else {
      // Finalization already invalidates the parser's stream state.
      if (parseOptionsForCall.final === true && chunkSession?.md === md)
        chunkSession = undefined
      else
        discardChunkSession()
      const mdState = md as unknown as Record<string, unknown>
      mdState.__markstreamLastReusePrefixCount = 0
      nextParsed = parseMarkdownToStructure(content, md, parseOptionsForCall)
      rawParserReusePrefix = Number(mdState.__markstreamLastReusePrefixCount) || 0
    }
    // The parser installs its fragment reference rule on first use.
    if (md === defaultMd && !parserHasCustomExtensions && !extendedParagraph)
      defaultRules = parserRules(md)
    const stablePatch = patch && patch.start > 0 ? patch : undefined
    const reuseStart = collectPerformanceMetrics
      ? getNow()
      : 0

    const isCustomBoundaryNode = hasCustomComponents
      ? (node: ParsedNode) => hasCustomComponentBoundary(
          node,
          customComponents,
          customComponentBoundaryCache,
        )
      : undefined

    const signatureTiming: ParsedNodeSignatureTimingMetrics | undefined = collectPerformanceMetrics
      ? {
          signatureMs: 0,
          stabilizeSignatureMs: 0,
          primeSignatureMs: 0,
          signatureCallCount: 0,
          stabilizeSignatureCallCount: 0,
          primeSignatureCallCount: 0,
        }
      : undefined
    let stabilizeMetrics: ParsedNodeStabilizeMetrics | undefined = collectPerformanceMetrics
      ? getInitialStabilizeMetrics(nextParsed.length)
      : undefined
    let stabilizeMs = 0
    let parsed: ParsedNode[]
    let primeStartIndex = 0
    let referenceDefinitionScanChars = 0

    const isFinalCommit = options.effectiveFinal.value === true || parseOptionsForCall.final === true

    if (extendedParagraph) {
      parsed = nextParsed
      primeStartIndex = 1
    }
    else if (canReuseParsedNodes) {
      const hasCustomHtmlTags = (mergedParseOptions.value.customHtmlTags?.length ?? 0) > 0
      const allowBasePrefixHandoff = !patch
        && !props.customMarkdownIt
        && !parserHasCustomExtensions
        && typeof mergedParseOptions.value.preTransformTokens !== 'function'
        && typeof mergedParseOptions.value.postTransformTokens !== 'function'
        && typeof mergedParseOptions.value.postTransformNodes !== 'function'
      const allowDirectPrefixHandoff = allowBasePrefixHandoff
        && (!isFinalCommit || rawParserReusePrefix > 0)

      const [rawMayAffectGlobalReferences, scannedChars] = scanGlobalReferenceAppend(
        previousContent,
        content,
        contentExtendsPrevious,
      )
      referenceDefinitionScanChars = scannedChars
      const mayAffectGlobalReferences = isFinalCommit && content === previousContent
        ? false
        : rawMayAffectGlobalReferences

      let verifiedReusePrefix = 0
      let brokeOnCustomMutation = false
      if (allowDirectPrefixHandoff && !mayAffectGlobalReferences) {
        const maxRefCheck = rawParserReusePrefix > 0
          ? Math.min(rawParserReusePrefix, previousRawParserNodes.length, nextParsed.length)
          : (!isFinalCommit && hasCustomHtmlTags ? Math.min(previousRawParserNodes.length, nextParsed.length) : 0)
        while (
          verifiedReusePrefix < maxRefCheck
          && nextParsed[verifiedReusePrefix] === previousRawParserNodes[verifiedReusePrefix]
        ) {
          verifiedReusePrefix += 1
        }
        if (verifiedReusePrefix > 0 && previousCustomBoundaryIndices.length > 0) {
          for (let i = 0; i < previousCustomBoundaryIndices.length; i++) {
            const idx = previousCustomBoundaryIndices[i]!
            if (idx >= verifiedReusePrefix)
              break
            const prevExposed = previousParsedNodes[idx]
            const nextRaw = nextParsed[idx]
            if (!prevExposed || !nextRaw || compareCheapParsedNodesIfSafe(prevExposed, nextRaw) !== true) {
              verifiedReusePrefix = idx
              brokeOnCustomMutation = true
              break
            }
          }
        }
      }

      const canUsePreviousDirtyStart = allowBasePrefixHandoff
        && !isFinalCommit
        && !mayAffectGlobalReferences
        && !hasCustomComponents
        && !hasCustomHtmlTags
        && parsedNodesDirtyStartIndexValue > 0
      const baseScanStart = canUsePreviousDirtyStart ? parsedNodesDirtyStartIndexValue : 0
      const scanStartIndex = allowDirectPrefixHandoff && !mayAffectGlobalReferences
        ? Math.max(baseScanStart, verifiedReusePrefix)
        : 0

      if (
        !stablePatch
        && !parserHasCustomExtensions
        && !hasCustomComponents
        && !mergedParseOptions.value.preTransformTokens
        && !mergedParseOptions.value.postTransformTokens
      ) {
        const limit = Math.min(previousParsedNodes.length, nextParsed.length)
        const descendantStart = patch ? 0 : scanStartIndex
        for (let index = descendantStart; index < limit; index++)
          reuseParsedDescendants(previousParsedNodes[index]!, nextParsed[index]!)
      }

      const stabilizeStart = collectPerformanceMetrics
        ? getNow()
        : 0
      const reuseDirtyTail = scanStartIndex <= 0 || brokeOnCustomMutation
      if (stablePatch) {
        const result = stabilizeChunkPatch(previousParsedNodes, stablePatch, reuseDirtyTail)
        parsed = result.nodes
        stabilizeMetrics = result.metrics
      }
      else if (signatureTiming) {
        const result = stabilizeParsedNodesWithMetrics(nextParsed, previousParsedNodes, signatureTiming, {
          isCustomBoundaryNode,
          reuseDirtyTail,
          scanStartIndex: patch ? 0 : scanStartIndex,
        })
        parsed = result.nodes
        stabilizeMetrics = result.metrics
      }
      else {
        const result = stabilizeParsedNodes(nextParsed, previousParsedNodes, {
          isCustomBoundaryNode,
          reuseDirtyTail,
          scanStartIndex: patch ? 0 : scanStartIndex,
        })
        parsed = result.nodes
        stabilizeMetrics = result.metrics
      }
      stabilizeMs = collectPerformanceMetrics
        ? getNow() - stabilizeStart
        : 0
      if (canUsePreviousDirtyStart) {
        primeStartIndex = parsed.length
      }
      else {
        primeStartIndex = stabilizeMetrics?.dirtyStartIndex == null || stabilizeMetrics.dirtyStartIndex < 0
          ? parsed.length
          : stabilizeMetrics.dirtyStartIndex
      }
    }
    else {
      parsed = nextParsed
      stabilizeMetrics = getInitialStabilizeMetrics(parsed.length)
    }

    if (hasCustomComponents) {
      const warmStart = canReuseParsedNodes
        ? (stabilizeMetrics?.dirtyStartIndex != null && stabilizeMetrics.dirtyStartIndex >= 0
            ? stabilizeMetrics.dirtyStartIndex
            : parsed.length)
        : 0

      if (warmStart < parsed.length) {
        // Keep previously recorded boundary indices strictly before warmStart.
        while (
          previousCustomBoundaryIndices.length > 0
          && previousCustomBoundaryIndices[previousCustomBoundaryIndices.length - 1]! >= warmStart
        ) {
          previousCustomBoundaryIndices.pop()
        }

        let copiedForExposure = parsed !== nextParsed
        for (let index = warmStart; index < parsed.length; index++) {
          const node = parsed[index]!
          const isReused = canReuseParsedNodes
            && index < previousParsedNodes.length
            && node === previousParsedNodes[index]
          if (isReused) {
            if (hasCustomComponentBoundary(node, customComponents, customComponentBoundaryCache))
              previousCustomBoundaryIndices.push(index)
            continue
          }
          if (hasCustomComponentBoundary(node, customComponents, customComponentBoundaryCache)) {
            const exposed = cloneParsedNodeTree(node)
            customComponentBoundaryCache.set(exposed as object, true)
            if (!copiedForExposure) {
              parsed = parsed.slice()
              copiedForExposure = true
            }
            parsed[index] = exposed
            previousCustomBoundaryIndices.push(index)
          }
        }
      }
      else if (parsed.length < previousParsedNodes.length) {
        while (
          previousCustomBoundaryIndices.length > 0
          && previousCustomBoundaryIndices[previousCustomBoundaryIndices.length - 1]! >= parsed.length
        ) {
          previousCustomBoundaryIndices.pop()
        }
      }
    }
    else if (previousCustomBoundaryIndices.length > 0) {
      previousCustomBoundaryIndices = []
    }

    if (options.effectiveFinal.value !== true) {
      if (signatureTiming)
        primeParsedNodeSignaturesWithMetrics(parsed, signatureTiming, primeStartIndex, isCustomBoundaryNode)
      else
        primeParsedNodeSignatures(parsed, primeStartIndex, isCustomBoundaryNode)
    }

    const nodeReuseMs = collectPerformanceMetrics
      ? getNow() - reuseStart
      : 0
    if (externalFrameCoalesced)
      parseCoalescedCount += externalFrameCoalesced.takeCoalescedCount()
    parseCommitCount += 1
    lastCommitWasPrefixAppend = contentExtendsPrevious && content.length > previousContent.length
    previousContent = content
    previousParserCacheSemanticKey = currentParserCacheSemanticKey
    previousNodeReuseSemanticKey = currentNodeReuseSemanticKey
    previousExternalNodeMutationBoundary = hasExternalNodeMutationBoundary
    previousCustomComponentsReuseKey = customComponentsReuseKey
    previousParsedNodes = parsed
    if (isFinalCommit) {
      previousRawParserNodes = []
      previousCustomBoundaryIndices = []
    }
    else {
      previousRawParserNodes = nextParsed
    }
    let dirtyStartIndex = stabilizeMetrics?.dirtyStartIndex ?? 0
    if (dirtyStartIndex > 0 && parsed[parsed.length - 1]?.type === 'footnote') {
      // Footnotes are emitted after the body, so even an unchanged definition
      // can move when more body text arrives. Keep that suffix mutable.
      dirtyStartIndex = Math.min(dirtyStartIndex, parsed.findIndex(node => node.type === 'footnote'))
    }
    commitParsedNodesDirtyStartIndex(dirtyStartIndex)

    if (collectPerformanceMetrics) {
      const streamStats = readStreamStats(md)
      const usedStream = typeof streamStats?.total === 'number'
        && streamStats.total > (streamStatsBefore?.total ?? 0)

      options.logPerf(usedStream ? 'parse(stream)' : 'parse(sync)', {
        rendererId: options.instanceMsgId,
        ms: Math.round(getNow() - parseStart),
        nodes: parsed.length,
        contentLength: content.length,
        parseCommitCount,
        parseCoalescedCount,
        nodeReuseMs,
        referenceDefinitionScanChars,
        signatureMs: signatureTiming?.signatureMs ?? 0,
        stabilizeSignatureMs: signatureTiming?.stabilizeSignatureMs ?? 0,
        primeSignatureMs: signatureTiming?.primeSignatureMs ?? 0,
        signatureCallCount: signatureTiming?.signatureCallCount ?? 0,
        stabilizeSignatureCallCount: signatureTiming?.stabilizeSignatureCallCount ?? 0,
        primeSignatureCallCount: signatureTiming?.primeSignatureCallCount ?? 0,
        stabilizeMs,
        ...(stabilizeMetrics ?? {}),
        ...(parserTiming
          ? Object.fromEntries(PARSE_TIMING_KEYS.map(key => [key, parserTiming[key] ?? 0]))
          : {}),
        ...(streamStats
          ? {
              streamMode: streamStats.lastMode,
              streamDelta: getStreamStatsDelta(streamStats, streamStatsBefore),
              streamStats,
            }
          : {}),
      })
    }

    return markRaw(parsed)
  })

  return {
    effectiveCustomHtmlTags,
    effectiveCustomHtmlTagsSet,
    mdBase,
    mdInstance,
    mergedParseOptions,
    getParsedNodesDirtyStartIndex: () => parsedNodesDirtyStartIndexValue,
    getParsedNodesRevision: () => parsedNodesRevisionCount,
    wasLastCommitPrefixAppend: () => lastCommitWasPrefixAppend,
    parsedNodes,
  }
}
