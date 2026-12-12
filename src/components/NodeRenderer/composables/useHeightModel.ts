import type { ParsedNode } from 'stream-markdown-parser'
import type { ComputedRef, Ref } from 'vue'
import type { EstimatedNodeHeight } from '../../../internal/heightEstimationExperiment'
import { toRaw } from 'vue'
import { clampInfographicPreviewHeight, clampMermaidPreviewHeight, estimateInfographicPreviewHeight, estimateMermaidPreviewHeight } from '../../../utils/diagramHeight'

const HEIGHT_CACHE_WIDTH_BUCKET_PX = 32

export const UNKNOWN_HEIGHT_CACHE_WIDTH_BUCKET = -1

export interface VirtualHeightSummary {
  totalNodes: number
  measuredCount: number
  estimatedCount: number
  averageNodeHeight: number
  topSpacerHeight: number
  bottomSpacerHeight: number
  estimatedTotalHeight: number
  width: number
}

export interface HeightModelOptions {
  parsedNodes: ComputedRef<ParsedNode[]>
  nodeHeights: Record<number, number>
  heightStats: {
    total: number
    count: number
  }
  heightTreeSize: Ref<number>
  heightSumTree: Ref<number[]>
  heightKnownTree: Ref<number[]>
  averageNodeHeight: ComputedRef<number>
  heightEstimationActive: ComputedRef<boolean>
  estimatedNodeHeights: ComputedRef<readonly (EstimatedNodeHeight | null)[]>
  getContainerWidth: () => number
  shouldCacheStaticFallbackHeight?: () => boolean
  hasCustomParagraphComponent?: () => boolean
  getPrefixCacheKeyParts: () => readonly unknown[]
  fenwickRangeSum: (tree: number[], start: number, end: number) => number
}

export interface BuildVirtualHeightSummaryOptions {
  topSpacerHeight: number
  bottomSpacerHeight: number
  width?: number
}

type HeightFallbackNode = ParsedNode & {
  code?: unknown
  language?: unknown
  header?: { cells?: unknown[] }
  content?: string
  level?: unknown
  depth?: unknown
  rows?: unknown[]
  children?: unknown[]
  items?: unknown[]
  cells?: unknown[]
  text?: string
}

const TEXT_LIKE_PARAGRAPH_LEAF_TYPES = new Set([
  'text',
  'inline_code',
  'emoji',
  'footnote_reference',
])
const TEXT_LIKE_PARAGRAPH_CONTAINER_TYPES = new Set([
  'strong',
  'emphasis',
  'strikethrough',
  'highlight',
  'insert',
  'subscript',
  'superscript',
  'link',
])

export function getHeightCacheWidthBucket(width: unknown) {
  const numeric = Number(width)
  if (!Number.isFinite(numeric) || numeric <= 0)
    return UNKNOWN_HEIGHT_CACHE_WIDTH_BUCKET

  return Math.round(numeric / HEIGHT_CACHE_WIDTH_BUCKET_PX)
}

function countHardLines(source: string) {
  let count = 1
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i)
    if (code === 10) {
      count++
    }
    else if (code === 13) {
      count++
      if (source.charCodeAt(i + 1) === 10)
        i++
    }
  }
  return count
}

export function estimateTextFallbackHeight(
  text: string,
  width: number,
  minHeight: number,
  lineHeight = 22,
) {
  const source = String(text ?? '')
  if (!source)
    return minHeight

  const charsPerLine = Math.max(18, Math.floor(Math.max(320, width) / 8))
  const hardLines = countHardLines(source)
  const softLines = Math.ceil(source.length / charsPerLine)
  const lines = Math.max(1, hardLines, softLines)

  return Math.max(minHeight, Math.ceil(lines * lineHeight + 12))
}

function estimateParagraphFallbackHeight(text: string, width: number) {
  const source = String(text ?? '')
  if (!source)
    return 28

  const charsPerLine = Math.max(18, Math.floor(Math.max(320, width) / 8))
  const hardLines = countHardLines(source)
  const softLines = Math.ceil(source.length / charsPerLine)
  const lines = Math.max(1, hardLines, softLines)
  if (lines <= 1)
    return 28

  return estimateTextFallbackHeight(source, width, 34)
}

function estimateHtmlBlockFallbackHeight(raw: string, width: number) {
  const details = raw.match(/^\s*<details\b([^>]*)>/i)
  if (details && !/(?:^|\s)open(?:\s|=|$)/i.test(details[1] ?? '')) {
    const summary = raw.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i)?.[1]
      ?.replace(/<[^>]*>/g, '')
      .trim()
    return estimateTextFallbackHeight(summary || 'Details', width, 28, 28)
  }

  return estimateTextFallbackHeight(raw, width, 96)
}

function estimateHeadingFallbackHeight(node: HeightFallbackNode) {
  const level = Number(node.level ?? node.depth)
  if (level >= 4)
    return 20
  if (level === 3)
    return 30
  if (level === 2)
    return 32
  return 44
}

function isTextLikeParagraphFallbackChild(value: unknown): boolean {
  if (!value || typeof value !== 'object')
    return false

  const node = value as HeightFallbackNode
  const type = String(node.type ?? '')
  if (TEXT_LIKE_PARAGRAPH_LEAF_TYPES.has(type))
    return true
  if (!TEXT_LIKE_PARAGRAPH_CONTAINER_TYPES.has(type))
    return false

  const children = node.children
  if (!Array.isArray(children) || !children.length)
    return true

  return children.every(isTextLikeParagraphFallbackChild)
}

function canTrustParagraphStaticFallback(node: HeightFallbackNode, hasCustomParagraphComponent: boolean) {
  if (hasCustomParagraphComponent)
    return false

  const children = node.children
  if (!Array.isArray(children) || !children.length)
    return true

  return children.every(isTextLikeParagraphFallbackChild)
}

function shouldSkipCustomParagraphEstimate(
  type: string | undefined,
  estimate: EstimatedNodeHeight | null | undefined,
  hasCustomParagraphComponent: boolean,
) {
  return Boolean(
    hasCustomParagraphComponent
    && estimate?.kind === 'simple-text'
    && (type === 'paragraph' || type === 'list_item' || type === 'list'),
  )
}

function extractVisibleFallbackText(value: unknown): string {
  if (!value || typeof value !== 'object')
    return ''

  const node = value as HeightFallbackNode
  const type = String(node.type ?? '')
  if (type === 'text')
    return String(node.content ?? node.raw ?? '')
  if (type === 'inline_code')
    return String(node.code ?? node.content ?? node.raw ?? '')
  if (type === 'emoji')
    return String((node as HeightFallbackNode & { name?: unknown }).name ?? node.raw ?? '')
  if (typeof node.text === 'string')
    return node.text

  const parts: string[] = []
  for (const key of ['children', 'items', 'cells', 'rows'] as const) {
    const child = node[key]
    if (Array.isArray(child)) {
      const text = child.map(extractVisibleFallbackText).filter(Boolean).join(' ')
      if (text)
        parts.push(text)
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function containsInlineCodeFallback(value: unknown): boolean {
  if (!value || typeof value !== 'object')
    return false

  const node = value as HeightFallbackNode
  if (node.type === 'inline_code')
    return true

  return (['children', 'items', 'cells', 'rows'] as const).some((key) => {
    const child = node[key]
    return Array.isArray(child) && child.some(containsInlineCodeFallback)
  })
}

function estimateListItemFallbackHeight(text: string, width: number) {
  if (!text)
    return 30

  const charsPerLine = Math.max(18, Math.floor(Math.max(320, width) / 8))
  const hardLines = text.split(/\r?\n/).length
  const softLines = Math.ceil(text.length / charsPerLine)
  const lines = Math.max(1, hardLines, softLines)

  return 30 + Math.max(0, lines - 1) * 26
}

function estimateListFallbackHeight(node: HeightFallbackNode, width: number) {
  const items = Array.isArray(node.items) ? node.items : []
  if (!items.length)
    return 48

  const baseHeight = Math.max(48, items.length * 30 + 12)
  let textHeight = 12
  for (const item of items) {
    const text = extractVisibleFallbackText(item) || String((item as HeightFallbackNode).raw ?? '')
    textHeight += estimateListItemFallbackHeight(text, width)
  }

  const wrappedExtra = Math.max(0, textHeight - baseHeight)
  if (items.length > 20) {
    const longListExtra = Math.round(items.length * 2.4)
    return Math.round(baseHeight + Math.max(longListExtra, Math.min(wrappedExtra, items.length * 3)))
  }

  if (wrappedExtra <= 0)
    return baseHeight

  const maxExtra = items.length > 8
    ? items.length * 8
    : wrappedExtra

  return Math.round(baseHeight + Math.min(wrappedExtra, maxExtra))
}

function getTableRowCells(row: unknown) {
  return Array.isArray((row as HeightFallbackNode | undefined)?.cells)
    ? ((row as HeightFallbackNode).cells ?? [])
    : []
}

function estimateTableRowFallbackHeight(cells: unknown[], width: number) {
  const columnCount = Math.max(1, cells.length)
  const cellWidth = Math.max(80, (width - 32) / columnCount)
  const charsPerLine = Math.max(10, Math.floor(cellWidth / 8))
  const maxLines = Math.max(1, ...cells.map((cell) => {
    const text = extractVisibleFallbackText(cell) || String((cell as HeightFallbackNode | undefined)?.raw ?? '')
    return Math.ceil(text.length / charsPerLine) || 1
  }))

  return 54 + Math.max(0, maxLines - 1) * 34 + (columnCount <= 3 && cells.some(containsInlineCodeFallback) ? 14 : 0)
}

function estimateTableFallbackHeight(node: HeightFallbackNode, width: number) {
  const rows: unknown[] = [
    ...(node.header ? [node.header] : []),
    ...(Array.isArray(node.rows) ? node.rows : []),
  ]
  if (!rows.length) {
    const rowCount = Array.isArray(node.children) ? node.children.length : 3
    return Math.max(120, rowCount * 38 + 48)
  }

  return Math.max(
    120,
    Math.round(4 + rows.reduce<number>((total, row) => {
      return total + estimateTableRowFallbackHeight(getTableRowCells(row), width)
    }, 0)),
  )
}

export function estimateStaticNodeHeightFallback(node: ParsedNode | undefined, width: number) {
  if (!node || typeof node !== 'object')
    return 32

  const fallbackNode = node as HeightFallbackNode
  const type = String(fallbackNode.type ?? '')
  const fallbackWidth = Number.isFinite(width) && width > 0 ? width : 640

  switch (type) {
    case 'heading':
      return estimateHeadingFallbackHeight(fallbackNode)

    case 'paragraph':
      return estimateParagraphFallbackHeight(
        String(fallbackNode.raw ?? fallbackNode.content ?? ''),
        fallbackWidth,
      )

    case 'list': {
      return estimateListFallbackHeight(fallbackNode, fallbackWidth)
    }

    case 'list_item':
      return estimateTextFallbackHeight(
        String(fallbackNode.raw ?? fallbackNode.content ?? ''),
        fallbackWidth,
        34,
      )

    case 'blockquote':
      return estimateTextFallbackHeight(
        String(fallbackNode.raw ?? fallbackNode.content ?? ''),
        fallbackWidth,
        56,
      )

    case 'table': {
      return estimateTableFallbackHeight(fallbackNode, fallbackWidth)
    }

    case 'code_block': {
      const language = String(fallbackNode.language ?? '').trim().toLowerCase()
      const code = String(fallbackNode.code ?? fallbackNode.raw ?? '')
      if (language === 'mermaid')
        return clampMermaidPreviewHeight(estimateMermaidPreviewHeight(code))
      if (language === 'infographic')
        return clampInfographicPreviewHeight(estimateInfographicPreviewHeight(code))
      return estimateTextFallbackHeight(
        code,
        fallbackWidth,
        96,
        20,
      )
    }

    case 'math_block':
      return 72

    case 'image':
      return 220

    case 'admonition':
    case 'vmr_container':
    case 'html_block':
      return estimateHtmlBlockFallbackHeight(
        String(fallbackNode.raw ?? fallbackNode.content ?? ''),
        fallbackWidth,
      )

    case 'thematic_break':
      return 24

    default:
      return estimateTextFallbackHeight(
        String(fallbackNode.raw ?? fallbackNode.content ?? ''),
        fallbackWidth,
        40,
      )
  }
}

export function useHeightModel(options: HeightModelOptions) {
  // Dual-Fenwick height index for `heightEstimationActive` mode:
  // Each node i has either a fixed height F(i) (measured / estimated / heading /
  // trusted small paragraph) or a clampable height max(avg, T(i)) where T(i) is
  // the integer static fallback height.
  // - If avg >= T(i): contributes (fixed=0, clamped=1) -> 1 * avg
  // - If avg < T(i):  contributes (fixed=T(i), clamped=0) -> T(i)
  // Keeping `estFixedSum` and `estClampedCount` as Fenwick trees makes single-node
  // measurements, range sums, and offset lookups O(log N), while averageNodeHeight
  // drift only updates nodes whose integer threshold T(i) crosses floor(avg).
  let estTreeSize = 0
  let estTreeCap = 0
  let estFixedSum = new Float64Array(0)
  let estClampedCount = new Int32Array(0)
  let estNodeFixedVal = new Float64Array(0)
  let estNodeClamped = new Uint8Array(0)
  let estNodeThreshold = new Int32Array(0)
  let estNodeMeasuredCache = new Float64Array(0)
  let estNodeEstimatedCache = new Float64Array(0)
  const estNodeRefCache: Array<ParsedNode | undefined> = []
  const thresholdBuckets = new Map<number, Set<number>>()

  let estDirty = true
  let estDirtyFrom = 0
  const estDirtySingles = new Set<number>()
  let estCacheKey = ''
  let estActiveAvg = -1

  // Static fallback estimation cache keyed by the parsed node object.
  const staticFallbackHeightCache = new WeakMap<object, { width: number, height: number }>()

  function getStaticFallbackNodeHeight(node: ParsedNode | undefined, width: number) {
    if (!node || typeof node !== 'object' || options.shouldCacheStaticFallbackHeight?.() === false)
      return estimateStaticNodeHeightFallback(node, width)

    const object = node as object
    const cached = staticFallbackHeightCache.get(object)
    if (cached && cached.width === width)
      return cached.height

    const height = estimateStaticNodeHeightFallback(node, width)
    staticFallbackHeightCache.set(object, { width, height })
    return height
  }

  function estFenwickAddFloat(index: number, delta: number) {
    if (delta === 0)
      return
    for (let i = index + 1; i <= estTreeSize; i += i & -i)
      estFixedSum[i] += delta
  }

  function estFenwickAddInt(index: number, delta: number) {
    if (delta === 0)
      return
    for (let i = index + 1; i <= estTreeSize; i += i & -i)
      estClampedCount[i] += delta
  }

  function estFenwickQueryFloat(endExclusive: number) {
    let sum = 0
    for (let i = endExclusive; i > 0; i -= i & -i)
      sum += estFixedSum[i]
    return sum
  }

  function estFenwickQueryInt(endExclusive: number) {
    let sum = 0
    for (let i = endExclusive; i > 0; i -= i & -i)
      sum += estClampedCount[i]
    return sum
  }

  function estFenwickRangeFloat(start: number, end: number) {
    if (end <= start)
      return 0
    const endSum = estFenwickQueryFloat(end)
    return start <= 0 ? endSum : endSum - estFenwickQueryFloat(start)
  }

  function estFenwickRangeInt(start: number, end: number) {
    if (end <= start)
      return 0
    const endSum = estFenwickQueryInt(end)
    return start <= 0 ? endSum : endSum - estFenwickQueryInt(start)
  }

  function ensureEstCapacity(needed: number) {
    if (needed <= estTreeCap)
      return
    let nextCap = estTreeCap > 0 ? estTreeCap : 64
    while (nextCap < needed)
      nextCap <<= 1

    const nextFixedSum = new Float64Array(nextCap + 1)
    const nextClampedCount = new Int32Array(nextCap + 1)
    const nextNodeFixedVal = new Float64Array(nextCap)
    const nextNodeClamped = new Uint8Array(nextCap)
    const nextNodeThreshold = new Int32Array(nextCap)
    const nextNodeMeasuredCache = new Float64Array(nextCap)
    const nextNodeEstimatedCache = new Float64Array(nextCap)

    if (estTreeSize > 0) {
      nextFixedSum.set(estFixedSum.subarray(0, estTreeSize + 1))
      nextClampedCount.set(estClampedCount.subarray(0, estTreeSize + 1))
      nextNodeFixedVal.set(estNodeFixedVal.subarray(0, estTreeSize))
      nextNodeClamped.set(estNodeClamped.subarray(0, estTreeSize))
      nextNodeThreshold.set(estNodeThreshold.subarray(0, estTreeSize))
      nextNodeMeasuredCache.set(estNodeMeasuredCache.subarray(0, estTreeSize))
      nextNodeEstimatedCache.set(estNodeEstimatedCache.subarray(0, estTreeSize))
    }

    estFixedSum = nextFixedSum
    estClampedCount = nextClampedCount
    estNodeFixedVal = nextNodeFixedVal
    estNodeClamped = nextNodeClamped
    estNodeThreshold = nextNodeThreshold
    estNodeMeasuredCache = nextNodeMeasuredCache
    estNodeEstimatedCache = nextNodeEstimatedCache
    estTreeCap = nextCap
  }

  function addThresholdBucket(threshold: number, index: number) {
    let set = thresholdBuckets.get(threshold)
    if (!set) {
      set = new Set<number>()
      thresholdBuckets.set(threshold, set)
    }
    set.add(index)
  }

  function removeThresholdBucket(threshold: number, index: number) {
    const set = thresholdBuckets.get(threshold)
    if (!set)
      return
    set.delete(index)
    if (set.size === 0)
      thresholdBuckets.delete(threshold)
  }

  function classifyNodeHeight(
    index: number,
    width: number,
    hasCustomParagraphComponent: boolean,
    nodes: ParsedNode[],
    estimates: readonly (EstimatedNodeHeight | null)[],
    rawHeights: Record<number, number>,
  ): { fixed: number, threshold: number, measured: number, estimated: number } {
    const measured = rawHeights[index]
    const measuredVal = Number.isFinite(measured) && measured > 0 ? measured : 0
    if (measuredVal > 0)
      return { fixed: measuredVal, threshold: 0, measured: measuredVal, estimated: 0 }

    const node = nodes[index]
    const type = (node as HeightFallbackNode | undefined)?.type
    const estimate = estimates[index]
    const estimated = estimate?.height
    const estimatedVal = !shouldSkipCustomParagraphEstimate(type, estimate, hasCustomParagraphComponent)
      && Number.isFinite(estimated)
      && estimated! > 0
      ? estimated!
      : 0
    if (estimatedVal > 0) {
      return { fixed: estimatedVal, threshold: 0, measured: 0, estimated: estimatedVal }
    }

    const staticHeight = getStaticFallbackNodeHeight(node, width)
    if (
      type === 'heading'
      || (
        type === 'paragraph'
        && staticHeight <= 28
        && canTrustParagraphStaticFallback(
          node as HeightFallbackNode,
          hasCustomParagraphComponent,
        )
      )
    ) {
      return { fixed: staticHeight, threshold: 0, measured: 0, estimated: 0 }
    }

    const threshold = Math.max(1, Math.ceil(staticHeight))
    return { fixed: 0, threshold, measured: 0, estimated: 0 }
  }

  function updateEstNode(
    index: number,
    avg: number,
    width: number,
    hasCustomParagraphComponent: boolean,
    nodes: ParsedNode[],
    estimates: readonly (EstimatedNodeHeight | null)[],
    rawHeights: Record<number, number>,
    canCacheNodeRef: boolean,
  ) {
    const node = nodes[index]
    const rawMeasured = rawHeights[index]
    const measuredVal = Number.isFinite(rawMeasured) && rawMeasured > 0 ? rawMeasured : 0
    const estObj = estimates[index]
    const estVal = estObj && Number.isFinite(estObj.height) && estObj.height > 0 ? estObj.height : 0
    if (
      canCacheNodeRef
      && estNodeRefCache[index] === node
      && estNodeMeasuredCache[index] === measuredVal
      && estNodeEstimatedCache[index] === estVal
    ) {
      return
    }

    const oldFixed = estNodeFixedVal[index]
    const oldClamped = estNodeClamped[index]
    const oldThreshold = estNodeThreshold[index]

    const { fixed, threshold } = classifyNodeHeight(index, width, hasCustomParagraphComponent, nodes, estimates, rawHeights)
    estNodeRefCache[index] = node
    estNodeMeasuredCache[index] = measuredVal
    estNodeEstimatedCache[index] = estVal

    let newFixed: number
    let newClamped: number
    if (threshold > 0) {
      if (avg >= threshold) {
        newFixed = 0
        newClamped = 1
      }
      else {
        newFixed = threshold
        newClamped = 0
      }
    }
    else {
      newFixed = fixed
      newClamped = 0
    }

    if (oldThreshold !== threshold) {
      if (oldThreshold > 0)
        removeThresholdBucket(oldThreshold, index)
      if (threshold > 0)
        addThresholdBucket(threshold, index)
      estNodeThreshold[index] = threshold
    }

    if (newFixed !== oldFixed) {
      estNodeFixedVal[index] = newFixed
      estFenwickAddFloat(index, newFixed - oldFixed)
    }
    if (newClamped !== oldClamped) {
      estNodeClamped[index] = newClamped
      estFenwickAddInt(index, newClamped - oldClamped)
    }
  }

  function applyAvgThresholdTransition(prevAvg: number, nextAvg: number, limit: number) {
    const oldFloor = Math.floor(prevAvg)
    const newFloor = Math.floor(nextAvg)
    if (oldFloor === newFloor || thresholdBuckets.size === 0)
      return

    if (newFloor > oldFloor) {
      const span = newFloor - oldFloor
      if (thresholdBuckets.size <= span) {
        for (const [threshold, indices] of thresholdBuckets) {
          if (threshold > oldFloor && threshold <= newFloor) {
            for (const index of indices) {
              if (index >= limit || estNodeClamped[index] === 1)
                continue
              estNodeFixedVal[index] = 0
              estNodeClamped[index] = 1
              estFenwickAddFloat(index, -threshold)
              estFenwickAddInt(index, 1)
            }
          }
        }
      }
      else {
        for (let threshold = oldFloor + 1; threshold <= newFloor; threshold++) {
          const indices = thresholdBuckets.get(threshold)
          if (!indices)
            continue
          for (const index of indices) {
            if (index >= limit || estNodeClamped[index] === 1)
              continue
            estNodeFixedVal[index] = 0
            estNodeClamped[index] = 1
            estFenwickAddFloat(index, -threshold)
            estFenwickAddInt(index, 1)
          }
        }
      }
    }
    else {
      const span = oldFloor - newFloor
      if (thresholdBuckets.size <= span) {
        for (const [threshold, indices] of thresholdBuckets) {
          if (threshold > newFloor && threshold <= oldFloor) {
            for (const index of indices) {
              if (index >= limit || estNodeClamped[index] === 0)
                continue
              estNodeFixedVal[index] = threshold
              estNodeClamped[index] = 0
              estFenwickAddFloat(index, threshold)
              estFenwickAddInt(index, -1)
            }
          }
        }
      }
      else {
        for (let threshold = newFloor + 1; threshold <= oldFloor; threshold++) {
          const indices = thresholdBuckets.get(threshold)
          if (!indices)
            continue
          for (const index of indices) {
            if (index >= limit || estNodeClamped[index] === 0)
              continue
            estNodeFixedVal[index] = threshold
            estNodeClamped[index] = 0
            estFenwickAddFloat(index, threshold)
            estFenwickAddInt(index, -1)
          }
        }
      }
    }
  }

  function resetEstTree() {
    estTreeSize = 0
    estNodeRefCache.length = 0
    thresholdBuckets.clear()
    estDirty = true
    estDirtyFrom = 0
    estDirtySingles.clear()
  }

  /**
   * Mark the fallback height index stale from `fromIndex` onward, or only for
   * a single index when `singleIndex === true` (O(log N) update).
   */
  function markFallbackHeightPrefixDirty(fromIndex = 0, singleIndex = false) {
    estDirty = true
    if (singleIndex) {
      if (fromIndex >= 0 && fromIndex < estDirtyFrom)
        estDirtySingles.add(fromIndex)
      return
    }
    if (fromIndex <= 0) {
      estDirtyFrom = 0
      estDirtySingles.clear()
      return
    }
    if (fromIndex < estDirtyFrom)
      estDirtyFrom = fromIndex
  }

  function getFallbackNodeHeight(index: number) {
    const measured = options.nodeHeights[index]
    if (Number.isFinite(measured) && measured > 0)
      return measured

    const node = options.parsedNodes.value[index]
    const type = (node as HeightFallbackNode | undefined)?.type
    const hasCustomParagraphComponent = Boolean(options.hasCustomParagraphComponent?.())
    const estimate = options.estimatedNodeHeights.value[index]
    const estimated = estimate?.height
    if (
      !shouldSkipCustomParagraphEstimate(type, estimate, hasCustomParagraphComponent)
      && Number.isFinite(estimated)
      && estimated > 0
    ) {
      return estimated
    }

    const staticHeight = getStaticFallbackNodeHeight(
      node,
      options.getContainerWidth() || 640,
    )
    if (
      type === 'heading'
      || (
        type === 'paragraph'
        && staticHeight <= 28
        && canTrustParagraphStaticFallback(
          node as HeightFallbackNode,
          hasCustomParagraphComponent,
        )
      )
    ) {
      return staticHeight
    }

    return Math.max(options.averageNodeHeight.value, staticHeight)
  }

  function syncEstimationTree() {
    const nodes = options.parsedNodes.value
    const total = nodes.length
    const key = options.getPrefixCacheKeyParts().join(':')
    const avg = options.averageNodeHeight.value

    if (estCacheKey !== key) {
      estCacheKey = key
      resetEstTree()
    }

    if (total <= 0) {
      if (estTreeSize > 0)
        resetEstTree()
      estActiveAvg = avg
      estDirty = false
      estDirtyFrom = 0
      return avg
    }

    // Dataset shrunk: full rebuild (rare).
    if (total < estTreeSize) {
      resetEstTree()
    }

    const prevSize = estTreeSize
    const width = options.getContainerWidth() || 640
    const hasCustomParagraphComponent = Boolean(options.hasCustomParagraphComponent?.())
    const estimates = options.estimatedNodeHeights.value
    const rawHeights = toRaw(options.nodeHeights)
    const canCacheNodeRef = options.shouldCacheStaticFallbackHeight?.() !== false

    if (prevSize === 0 || estDirtyFrom === 0) {
      // Full build in O(N) linear time (zero log-N factor per node!).
      ensureEstCapacity(total)
      thresholdBuckets.clear()
      estTreeSize = total
      estActiveAvg = avg
      estFixedSum.fill(0, 0, total + 1)
      estClampedCount.fill(0, 0, total + 1)
      estNodeRefCache.length = total

      for (let i = 0; i < total; i++) {
        const { fixed, threshold, measured, estimated } = classifyNodeHeight(i, width, hasCustomParagraphComponent, nodes, estimates, rawHeights)
        estNodeRefCache[i] = nodes[i]
        estNodeMeasuredCache[i] = measured
        estNodeEstimatedCache[i] = estimated
        let fVal: number
        let cVal: number
        if (threshold > 0) {
          addThresholdBucket(threshold, i)
          if (avg >= threshold) {
            fVal = 0
            cVal = 1
          }
          else {
            fVal = threshold
            cVal = 0
          }
        }
        else {
          fVal = fixed
          cVal = 0
        }
        estNodeFixedVal[i] = fVal
        estNodeClamped[i] = cVal
        estNodeThreshold[i] = threshold
        estFixedSum[i + 1] += fVal
        estClampedCount[i + 1] += cVal
        const parent = (i + 1) + ((i + 1) & -(i + 1))
        if (parent <= total) {
          estFixedSum[parent] += estFixedSum[i + 1]
          estClampedCount[parent] += estClampedCount[i + 1]
        }
      }

      estDirty = false
      estDirtyFrom = total
      estDirtySingles.clear()
      return avg
    }

    // Incremental path: handle averageNodeHeight threshold crossings first on [0, prevSize).
    if (estActiveAvg !== avg) {
      applyAvgThresholdTransition(estActiveAvg, avg, prevSize)
      estActiveAvg = avg
    }

    // Grow Fenwick arrays incrementally if nodes were appended.
    if (total > prevSize) {
      ensureEstCapacity(total)
      estFixedSum.fill(0, prevSize + 1, total + 1)
      estClampedCount.fill(0, prevSize + 1, total + 1)
      estNodeFixedVal.fill(0, prevSize, total)
      estNodeClamped.fill(0, prevSize, total)
      estNodeThreshold.fill(0, prevSize, total)
      estNodeMeasuredCache.fill(0, prevSize, total)
      estNodeEstimatedCache.fill(0, prevSize, total)
      estNodeRefCache.length = total
      for (let i = prevSize; i < total; i++)
        estNodeRefCache[i] = undefined

      // Populate new Fenwick slots whose covered range crosses `prevSize`.
      for (let treeIndex = prevSize + 1; treeIndex <= total; treeIndex++) {
        const rangeStart = treeIndex - (treeIndex & -treeIndex)
        if (rangeStart >= prevSize)
          continue
        estFixedSum[treeIndex] += estFenwickRangeFloat(rangeStart, prevSize)
        estClampedCount[treeIndex] += estFenwickRangeInt(rangeStart, prevSize)
      }

      estTreeSize = total
      if (estDirtyFrom > prevSize)
        estDirtyFrom = prevSize
    }

    if (!estDirty && estDirtyFrom >= total && estDirtySingles.size === 0)
      return avg

    const rangeStart = Math.min(estDirtyFrom, total)
    if (estDirtySingles.size > 0) {
      for (const idx of estDirtySingles) {
        if (idx >= 0 && idx < rangeStart)
          updateEstNode(idx, avg, width, hasCustomParagraphComponent, nodes, estimates, rawHeights, canCacheNodeRef)
      }
      estDirtySingles.clear()
    }

    for (let i = rangeStart; i < total; i++) {
      updateEstNode(i, avg, width, hasCustomParagraphComponent, nodes, estimates, rawHeights, canCacheNodeRef)
    }

    estDirty = false
    estDirtyFrom = total
    return avg
  }

  function estimateHeightRangeFromPrefix(start: number, end: number) {
    const total = options.parsedNodes.value.length
    const boundedStart = clamp(Math.trunc(start), 0, total)
    const boundedEnd = clamp(Math.trunc(end), boundedStart, total)
    if (boundedStart >= boundedEnd)
      return 0

    const avg = syncEstimationTree()
    return estFenwickRangeFloat(boundedStart, boundedEnd)
      + estFenwickRangeInt(boundedStart, boundedEnd) * avg
  }

  function estimateIndexForOffsetFromPrefix(offsetPx: number) {
    const total = options.parsedNodes.value.length
    if (total <= 0)
      return 0
    if (offsetPx <= 0)
      return 0

    const avg = syncEstimationTree()
    let pos = 0
    let accFixed = 0
    let accClamped = 0
    let bit = 1
    while ((bit << 1) <= total)
      bit <<= 1

    while (bit > 0) {
      const next = pos + bit
      if (next <= total) {
        const nextHeight = (accFixed + estFixedSum[next]) + (accClamped + estClampedCount[next]) * avg
        if (nextHeight < offsetPx) {
          pos = next
          accFixed += estFixedSum[next]
          accClamped += estClampedCount[next]
        }
      }
      bit >>= 1
    }

    return Math.min(pos, total - 1)
  }

  function estimateHeightRange(start: number, end: number) {
    if (start >= end)
      return 0
    if (options.heightEstimationActive.value) {
      return estimateHeightRangeFromPrefix(start, end)
    }
    if (options.heightTreeSize.value !== options.parsedNodes.value.length) {
      let total = 0
      for (let i = start; i < end; i++)
        total += options.nodeHeights[i] ?? options.averageNodeHeight.value
      return total
    }
    const sumTree = options.heightSumTree.value
    const countTree = options.heightKnownTree.value
    if (!sumTree.length || !countTree.length) {
      let total = 0
      for (let i = start; i < end; i++)
        total += options.nodeHeights[i] ?? options.averageNodeHeight.value
      return total
    }
    const sumKnown = options.fenwickRangeSum(sumTree, start, end)
    const countKnown = options.fenwickRangeSum(countTree, start, end)
    const unknownCount = (end - start) - countKnown
    return sumKnown + unknownCount * options.averageNodeHeight.value
  }

  function estimateIndexForOffset(offsetPx: number) {
    if (offsetPx <= 0)
      return 0
    const nodes = options.parsedNodes.value
    if (options.heightEstimationActive.value) {
      return estimateIndexForOffsetFromPrefix(offsetPx)
    }
    if (options.heightTreeSize.value === nodes.length && options.heightSumTree.value.length && options.heightKnownTree.value.length) {
      const avg = options.averageNodeHeight.value
      const sumTree = options.heightSumTree.value
      const countTree = options.heightKnownTree.value
      const total = nodes.length
      let pos = 0
      let accSum = 0
      let accCount = 0
      let bit = 1
      while ((bit << 1) <= total)
        bit <<= 1
      while (bit > 0) {
        const next = pos + bit
        if (next <= total) {
          const nextSum = accSum + sumTree[next]
          const nextCount = accCount + countTree[next]
          const nextHeight = nextSum + (next - nextCount) * avg
          if (nextHeight < offsetPx) {
            pos = next
            accSum = nextSum
            accCount = nextCount
          }
        }
        bit >>= 1
      }
      return Math.min(pos, total - 1)
    }
    let remaining = offsetPx
    for (let i = 0; i < nodes.length; i++) {
      const height = options.nodeHeights[i] ?? options.averageNodeHeight.value
      if (remaining <= height)
        return i
      remaining -= height
    }
    return Math.max(0, nodes.length - 1)
  }

  function estimateIndexForOffsetFromEnd(offsetPx: number) {
    const nodes = options.parsedNodes.value
    if (!nodes.length)
      return 0
    if (offsetPx <= 0)
      return Math.max(0, nodes.length - 1)
    if (options.heightEstimationActive.value) {
      const totalHeight = estimateHeightRangeFromPrefix(0, nodes.length)
      return estimateIndexForOffsetFromPrefix(Math.max(0, totalHeight - offsetPx))
    }
    if (options.heightTreeSize.value === nodes.length) {
      const totalHeight = estimateHeightRange(0, nodes.length)
      const target = Math.max(0, totalHeight - offsetPx)
      return estimateIndexForOffset(target)
    }
    let remaining = offsetPx
    for (let i = nodes.length - 1; i >= 0; i--) {
      const height = options.nodeHeights[i] ?? options.averageNodeHeight.value
      if (remaining <= height)
        return i
      remaining -= height
    }
    return 0
  }

  function getEstimatedNodeHeightCount() {
    if (!options.heightEstimationActive.value)
      return 0

    let count = 0
    const estimates = options.estimatedNodeHeights.value
    for (let i = 0; i < estimates.length; i++) {
      if (!estimates[i])
        continue

      const measuredHeight = options.nodeHeights[i]
      if (Number.isFinite(measuredHeight) && measuredHeight > 0)
        continue

      count++
    }
    return count
  }

  function buildVirtualHeightSummary(summaryOptions: BuildVirtualHeightSummaryOptions): VirtualHeightSummary {
    const totalNodes = options.parsedNodes.value.length

    return {
      totalNodes,
      measuredCount: options.heightStats.count,
      estimatedCount: getEstimatedNodeHeightCount(),
      averageNodeHeight: options.averageNodeHeight.value,
      topSpacerHeight: summaryOptions.topSpacerHeight,
      bottomSpacerHeight: summaryOptions.bottomSpacerHeight,
      estimatedTotalHeight: estimateHeightRange(0, totalNodes),
      width: summaryOptions.width ?? options.getContainerWidth(),
    }
  }

  return {
    markFallbackHeightPrefixDirty,
    getFallbackNodeHeight,
    estimateHeightRange,
    estimateIndexForOffset,
    estimateIndexForOffsetFromEnd,
    getEstimatedNodeHeightCount,
    buildVirtualHeightSummary,
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}
