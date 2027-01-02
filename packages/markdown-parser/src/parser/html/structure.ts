import type { MarkdownIt, Token } from '../../markdown-it-types'
import type { HtmlBlockNode, MarkdownToken, ParsedNode, ParseOptions } from '../../types'
import type { ParseContext } from '../parse-context'
import { NON_STRUCTURING_HTML_TAGS } from '../../htmlTags'
import { findTagCloseIndexOutsideQuotes, parseTagAttrs } from '../../htmlTagUtils'
import { isCacheStableLinkValidator } from '../../plugins/linkTokenMetadata'
import { parseHtmlBlock } from '../node-parsers/html-block-parser'
import { createSourceMapFromOffsets } from '../node-source-map'
import { createChildParseContext } from '../parse-context'
import { canReuseStructuredStreamNodes } from '../reuse/structured-node-reuse'
import {
  buildHtmlBlockContent,
  canFindNodeRawAfterSourceIndex,
  extendHtmlBlockCloseToLineEnding,
  findApproximateConsumedPrefixEnd,
  findLastClosingTagStart,
  findLineEndingNormalizedEnd,
  findNextHtmlBlockFromSource,
  getMergeableNodeRaw,
  isCloseOnlyHtmlBlockForTag,
} from './source-scanner'

type ParsedNodeWithFields = ParsedNode & {
  children?: ParsedNode[]
  content?: unknown
  tag?: unknown
}

export interface HtmlStructureContext {
  getInternalNodeSourceRange: (node: ParsedNode) => { start: number, end: number } | undefined
  markdownIt: MarkdownIt
  parseFragment: (fragment: string, options: ParseContext) => ParsedNode[]
}

function isDetailsOpenHtmlBlock(node: ParsedNode): node is HtmlBlockNode {
  if (node.type !== 'html_block')
    return false
  if (String(node.tag ?? '').toLowerCase() !== 'details')
    return false
  const raw = String(node.raw ?? node.content ?? '')
  return /^\s*<details\b/i.test(raw)
}

function isDetailsCloseHtmlBlock(node: ParsedNode): node is HtmlBlockNode {
  if (node.type !== 'html_block')
    return false
  const raw = String(node.raw ?? node.content ?? '')
  return /^\s*<\/details\b/i.test(raw)
}

export function buildDetailsChildParseOptions(options: ParseContext, final: boolean): ParseContext {
  const childOptions: ParseOptions = {
    final,
    requireClosingStrong: options.requireClosingStrong,
    customHtmlTags: options.customHtmlTags,
    validateLink: options.validateLink,
  }
  return createChildParseContext(options, childOptions, {
    detailsFragmentDepth: (options.detailsFragmentDepth ?? 0) + 1,
    disableStreamParse: true,
    disableStructuredReuse: true,
    isFragment: true,
  })
}

const STRUCTURED_HTML_WRAPPER_BLOCK_TYPES = new Set([
  'admonition',
  'blockquote',
  'code_block',
  'definition_list',
  'footnote',
  'heading',
  'list',
  'math_block',
  'table',
  'thematic_break',
])

const STRUCTURED_HTML_WRAPPER_MARKER_RE = /(?:^|\n)\s{0,3}(?:#{1,6}\s+\S|[-+*]\s+\S|\d+[.)]\s+\S|>\s*\S|`{3,}|~{3,}|(?:\*{3,}|-{3,}|_{3,})(?:\s|$)|\|.*\|)/m
const INDENTED_CODE_MARKER_RE = /(?:^|\n)(?: {4}|\t)(?![ \t]*<)\S/m

function hasStructuredHtmlWrapperMarkers(fragment: string) {
  return /\n\s*\n/.test(fragment)
    || STRUCTURED_HTML_WRAPPER_MARKER_RE.test(fragment)
    || INDENTED_CODE_MARKER_RE.test(fragment)
}

function shouldStructureGenericHtmlBlockChildren(
  children: ParsedNode[],
) {
  if (children.length === 0)
    return false

  if (children.some(child => STRUCTURED_HTML_WRAPPER_BLOCK_TYPES.has(String(child?.type ?? '').toLowerCase())))
    return true

  if (children.some((child) => {
    if (child?.type !== 'html_block')
      return false
    const childFields = child as ParsedNodeWithFields
    return Array.isArray(childFields.children) && childFields.children.length > 0
  })) {
    return true
  }

  if (children.length > 1)
    return true

  const [first] = children
  return Boolean(first && first.type === 'paragraph')
}

function splitSiblingHtmlBlockFragments(fragment: string) {
  const blocks: string[] = []
  let cursor = 0

  while (cursor < fragment.length) {
    while (/\s/.test(fragment[cursor] ?? ''))
      cursor++
    if (cursor >= fragment.length)
      break

    const tagMatch = fragment.slice(cursor).match(/^<([A-Z][\w:-]*)/i)
    if (!tagMatch?.[1])
      return null

    const exact = findNextHtmlBlockFromSource(fragment, tagMatch[1], cursor)
    if (!exact || exact.start !== cursor)
      return null

    blocks.push(exact.raw)
    cursor = exact.end
  }

  return blocks.length > 1 ? blocks : null
}

function parseDetailsFragmentChildren(
  fragment: string,
  context: HtmlStructureContext,
  options: ParseContext,
) {
  if (!fragment.trim())
    return []

  return context.parseFragment(fragment, options)
}

function parseSiblingHtmlBlockChildren(
  blocks: string[],
  context: HtmlStructureContext,
  options: ParseContext,
  final: boolean,
  useCache: boolean,
) {
  const customHtmlTags = options.customHtmlTags?.join('\0') ?? ''
  const runtime = options.runtime
  const previous = useCache ? runtime?.siblingHtmlChildren : undefined
  const canReuse = previous
    && previous.final === final
    && previous.customHtmlTags === customHtmlTags
    && previous.requireClosingStrong === options.requireClosingStrong
    && previous.validateLink === options.validateLink

  const children = blocks.map((block, index) => {
    if (canReuse && previous.blocks[index] === block)
      return previous.children[index]
    return parseDetailsFragmentChildren(block, context, options)
  })

  if (useCache && runtime) {
    runtime.siblingHtmlChildren = {
      blocks,
      children,
      customHtmlTags,
      final,
      requireClosingStrong: options.requireClosingStrong,
      validateLink: options.validateLink,
    }
  }

  return children.flat()
}

// An unclosed wrapper swallows everything after it, so its children are the
// parse of the rest of the document; each of those children can again be an
// unclosed wrapper, which made the pass re-parse the whole tail per level
// (400 one-line blocks in 7 KB nested 400 deep and took ~1.1 s). Closed
// wrappers cannot grow this way - their inner text is bounded by their own
// close tag - so the bound only applies to unclosed ones. Eight levels of an
// unfinished wrapper is well past anything a streamed message produces.
const MAX_UNCLOSED_HTML_CHILD_DEPTH = 8
const MAX_CLOSED_HTML_CHILD_DEPTH = 64
let htmlChildStructureDepth = 0

export function structureGenericHtmlBlockChildren(
  nodes: ParsedNode[],
  context: HtmlStructureContext,
  options: ParseContext,
  final: boolean,
): ParsedNode[] {
  const processNode = (node: ParsedNode): ParsedNode => {
    if (node?.type !== 'html_block')
      return node

    const fields = node as ParsedNodeWithFields
    const tag = String(fields.tag ?? '').toLowerCase()
    if (!tag || tag === 'details' || NON_STRUCTURING_HTML_TAGS.has(tag) || Array.isArray(fields.children))
      return node

    const raw = String(node.raw ?? fields.content ?? '')
    if (!raw)
      return node

    const openEnd = findTagCloseIndexOutsideQuotes(raw)
    if (openEnd === -1)
      return node

    const exact = findNextHtmlBlockFromSource(raw, tag, 0)
    const closeStart = exact?.closeStart ?? -1
    const hasClose = exact?.closed === true && closeStart >= openEnd + 1
    const maxDepth = hasClose ? MAX_CLOSED_HTML_CHILD_DEPTH : MAX_UNCLOSED_HTML_CHILD_DEPTH
    if (htmlChildStructureDepth >= maxDepth)
      return node
    const innerRaw = hasClose
      ? raw.slice(openEnd + 1, closeStart)
      : raw.slice(openEnd + 1)

    if (!innerRaw.trim())
      return node
    if (!hasStructuredHtmlWrapperMarkers(innerRaw))
      return node

    const childOptions = buildDetailsChildParseOptions(options, final)
    const siblingHtmlBlocks = hasClose ? null : splitSiblingHtmlBlockFragments(innerRaw)
    const useSiblingCache = !options.isFragment
      && typeof options.preTransformTokens !== 'function'
      && typeof options.postTransformTokens !== 'function'
      && typeof options.postTransformNodes !== 'function'
      && (context.markdownIt as unknown as Record<string, unknown>).__markstreamHasCustomParserExtensions === false
      && isCacheStableLinkValidator(options.validateLink)
    let children: ParsedNode[]
    htmlChildStructureDepth++
    try {
      children = siblingHtmlBlocks
        ? parseSiblingHtmlBlockChildren(siblingHtmlBlocks, context, childOptions, final, useSiblingCache)
        : parseDetailsFragmentChildren(innerRaw, context, childOptions)
    }
    finally {
      htmlChildStructureDepth--
    }
    if (!shouldStructureGenericHtmlBlockChildren(children))
      return node

    fields.children = children
    return node
  }

  for (let i = 0; i < nodes.length; i++)
    processNode(nodes[i])
  return nodes
}

export function hasTopLevelHtmlBlock(nodes: ParsedNode[], start = 0) {
  for (let i = start; i < nodes.length; i++) {
    if (nodes[i]?.type === 'html_block')
      return true
  }
  return false
}

function parseSummaryChildren(
  fragment: string,
  context: HtmlStructureContext,
  options: ParseContext,
) {
  const children = parseDetailsFragmentChildren(fragment, context, options)
  const onlyChild = children[0] as ParsedNode & { children?: ParsedNode[] } | undefined
  if (children.length === 1 && onlyChild?.type === 'paragraph' && Array.isArray(onlyChild.children))
    return onlyChild.children
  return children
}

function buildStructuredSummaryNode(
  summaryRaw: string,
  context: HtmlStructureContext,
  options: ParseContext,
) {
  const summaryNode = parseHtmlBlock({ content: summaryRaw } as MarkdownToken) as ParsedNode & Record<string, unknown>
  const openEnd = findTagCloseIndexOutsideQuotes(summaryRaw)
  const closeStart = findLastClosingTagStart(summaryRaw, 'summary')

  if (openEnd !== -1 && closeStart !== -1 && closeStart >= openEnd + 1) {
    const summaryInner = summaryRaw.slice(openEnd + 1, closeStart)
    const children = parseSummaryChildren(summaryInner, context, options)
    if (children.length > 0)
      summaryNode.children = children
  }

  summaryNode.raw = summaryRaw
  return summaryNode as ParsedNode
}

function buildDetailsPrefixChildren(
  openRaw: string,
  context: HtmlStructureContext,
  options: ParseContext,
) {
  const openEnd = findTagCloseIndexOutsideQuotes(openRaw)
  if (openEnd === -1)
    return []

  const innerPrefix = openRaw.slice(openEnd + 1)
  if (!innerPrefix.trim())
    return []

  // A summary inside a nested details belongs to that child. Splitting
  // around it here would detach both the summary and its following body.
  const summaryBlock = findNextHtmlBlockFromSource(innerPrefix, 'summary', 0)
  if (!summaryBlock || /<details(?=[\s/>])/i.test(innerPrefix.slice(0, summaryBlock.start)))
    return parseDetailsFragmentChildren(innerPrefix, context, options)

  const beforeSummary = innerPrefix.slice(0, summaryBlock.start)
  const afterSummary = innerPrefix.slice(summaryBlock.end)

  return [
    ...parseDetailsFragmentChildren(beforeSummary, context, options),
    buildStructuredSummaryNode(summaryBlock.raw, context, options),
    ...parseDetailsFragmentChildren(afterSummary, context, options),
  ]
}

// Match locally: a later LF copy can otherwise steal an earlier CRLF block.
// Split siblings can lose their map, leaving only the previous cursor.
function findDetailsRange(
  node: ParsedNode,
  raw: string,
  source: string,
  cursor: number,
  context: HtmlStructureContext,
  options: ParseContext | undefined,
  final: boolean,
) {
  const mapped = context.getInternalNodeSourceRange(node)?.start
  const start = mapped != null && mapped > cursor ? mapped : extendHtmlBlockCloseToLineEnding(source, cursor)
  // Match the whitespace stripped by the tokenizer when splitting siblings.
  let tokenStart = start
  if (raw.startsWith('<')) {
    while (tokenStart < source.length && /\s/.test(source[tokenStart]))
      tokenStart++
  }
  if (source.startsWith(raw, tokenStart))
    return { start, end: tokenStart + raw.length }
  if (raw.includes('\n')) {
    const end = findLineEndingNormalizedEnd(source, tokenStart, raw, final || options?.isFragment ? undefined : options?.runtime)
    if (end !== -1)
      return { start, end }
  }
  return undefined
}

export function detailsTokenDepth(raw: string) {
  const block = findNextHtmlBlockFromSource(raw, 'details', 0)
  return block?.closed ? 0 : block?.openDepth ?? 1
}

// Each level of details parses what is in it again. For one that isn't closed that is the rest of the
// source, so deeper ones stay as they are.
const MAX_DETAILS_LEVELS = 16

export interface DetailsBlockBoundaryRecord {
  preEnd: number
  postEnd: number
  cursor: number
  closed: boolean
  rawEnd: number
  endsWithNewline: boolean
}

export function combineStructuredDetailsHtmlBlocks(
  nodes: ParsedNode[],
  source: string,
  context: HtmlStructureContext,
  options: ParseContext,
  final: boolean,
  sourceCursor = 0,
  boundariesOut?: DetailsBlockBoundaryRecord[],
  level = options.detailsFragmentDepth ?? 0,
): [ParsedNode[], number] {
  // Re-parsing a grouped opener restarts markdown-it's nesting budget.
  // Keep deeper tokens intact rather than recursively parsing every suffix.
  if (level >= MAX_DETAILS_LEVELS)
    return [nodes, sourceCursor]

  const merged: ParsedNode[] = []
  let cursor = sourceCursor

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const nodeRaw = getMergeableNodeRaw(node)
    if (!isDetailsOpenHtmlBlock(node)) {
      const nodePos = findNodeRawPosition(node, nodeRaw, source, cursor, context)
      if (nodePos !== -1)
        cursor = nodePos + nodeRaw.length
      merged.push(node)
      if (boundariesOut) {
        const nodeLoading = (node as { loading?: boolean }).loading === true
        const range = context.getInternalNodeSourceRange(node)
        const boundaryCursor = Math.max(cursor, range?.end ?? cursor)
        boundariesOut.push({
          preEnd: i + 1,
          postEnd: merged.length,
          cursor: boundaryCursor,
          closed: !nodeLoading,
          rawEnd: boundaryCursor,
          endsWithNewline: true,
        })
      }
      continue
    }

    const opener = findDetailsRange(node, nodeRaw, source, cursor, context, options, final)
    if (!opener) {
      merged.push(node)
      if (boundariesOut) {
        boundariesOut.push({
          preEnd: i + 1,
          postEnd: merged.length,
          cursor,
          closed: false,
          rawEnd: source.length,
          endsWithNewline: false,
        })
      }
      continue
    }

    const openStart = opener.start
    const openRaw = source.slice(openStart, opener.end)
    // A compact details consumes no subsequent close token, including
    // when nested inside an outer block that does need one.
    const openDepth = detailsTokenDepth(openRaw)
    let depth = openDepth
    let closeIndex = -1
    for (let j = i + 1; depth > 0 && j < nodes.length; j++) {
      const current = nodes[j]
      if (isDetailsOpenHtmlBlock(current)) {
        depth += detailsTokenDepth(getMergeableNodeRaw(current))
        continue
      }
      if (!isDetailsCloseHtmlBlock(current))
        continue
      depth--
      if (depth === 0) {
        closeIndex = j
        break
      }
    }

    const closeRaw = closeIndex === -1
      ? '</details>'
      : String(nodes[closeIndex].raw ?? getMergeableNodeRaw(nodes[closeIndex]) ?? '</details>')

    // Fast path: check the stitched-details cache BEFORE scanning source or
    // slicing substrings when a previously closed reused details opener sits at
    // the exact same source offset with identical raw content.
    const stitchCache = canReuseStructuredStreamNodes(options)
      ? options.runtime?.detailsStitchCache
      : undefined
    const cachedDetails = stitchCache?.get(node)
    if (cachedDetails
      && cachedDetails.explicitClose
      && cachedDetails.openStart === openStart
      && cachedDetails.openRaw === openRaw
      && cachedDetails.closeRaw === closeRaw
      && source.startsWith(cachedDetails.mergedRaw, openStart)
      && (cachedDetails.mergedRaw.endsWith('\n')
        || cachedDetails.closeSliceEnd === source.length
        || (source.charCodeAt(cachedDetails.closeSliceEnd) !== 10 && source.charCodeAt(cachedDetails.closeSliceEnd) !== 13))) {
      merged.push(cachedDetails.node)
      cursor = cachedDetails.closeSliceEnd
      if (closeIndex !== -1)
        i = closeIndex
      if (boundariesOut) {
        boundariesOut.push({
          preEnd: i + 1,
          postEnd: merged.length,
          cursor,
          closed: true,
          rawEnd: cachedDetails.closeSliceEnd,
          endsWithNewline: cachedDetails.mergedRaw.endsWith('\n'),
        })
      }
      continue
    }

    const exact = findNextHtmlBlockFromSource(source, 'details', openStart)
    const selfContained = closeIndex === -1 && exact?.closed === true

    const effectiveOpenRaw = selfContained
      ? (() => {
          const ct = findLastClosingTagStart(openRaw, 'details')
          return ct !== -1 ? openRaw.slice(0, ct) : openRaw
        })()
      : openRaw

    // The scanner's offsets are absolute. The token can include indentation
    // before '<' and text after the closing tag, neither of which is in exact.raw.
    const explicitClose = exact?.closed === true
    // A self-closing tag with inline text still owns that token. Preserve
    // its text in both the source slice and the rendered Markdown.
    const inlineTail = explicitClose && exact.closeStart == null && source.slice(exact.end, opener.end).trim() !== ''
    const closeStart = explicitClose ? exact.closeStart ?? (inlineTail ? opener.end : exact.end) : source.length
    const openTagEndIndex = findTagCloseIndexOutsideQuotes(openRaw)
    // Derive the content boundaries from the source open tag rather than the
    // cached fragment raw: the stream can commit the `<details>` opener as a
    // stable group before its `<summary>` arrives, freezing a partial fragment
    // (`<details open>\n`). Only the source is authoritative for where the
    // opener ends and the rendered middle begins, so a full parse and the
    // split-fragment stream produce identical content.
    const middleSourceStart = openTagEndIndex !== -1
      ? openStart + openTagEndIndex + 1
      : openStart + openRaw.length
    const middleSource = source.slice(middleSourceStart, closeStart)
    const lineEnd = explicitClose ? Math.max(closeStart, extendHtmlBlockCloseToLineEnding(source, exact.end)) : source.length
    const tokenEnd = explicitClose && closeIndex !== -1
      ? findLineEndingNormalizedEnd(source, closeStart, closeRaw.trimStart())
      : -1
    // A trailing '<' may start a sibling or a still-incomplete outer close.
    const pendingTag = !final && tokenEnd === source.length && tokenEnd > lineEnd
      && '</details>'.startsWith(source.slice(lineEnd).trim().toLowerCase())
    const closeSliceEnd = pendingTag ? lineEnd : Math.max(lineEnd, tokenEnd)
    const hasClosedBoundary = explicitClose && tokenEnd <= lineEnd
    const renderedCloseRaw = explicitClose
      ? source.slice(closeStart, closeSliceEnd)
      : closeRaw
    const mergedRaw = explicitClose
      ? source.slice(openStart, closeSliceEnd)
      : source.slice(openStart)

    if (cachedDetails
      && cachedDetails.openRaw === openRaw
      && cachedDetails.explicitClose === explicitClose
      && cachedDetails.closeSliceEnd === closeSliceEnd
      && cachedDetails.middleSource === middleSource) {
      merged.push(cachedDetails.node)
      cursor = explicitClose ? closeSliceEnd : source.length
      if (boundariesOut) {
        boundariesOut.push({
          preEnd: (closeIndex !== -1 ? closeIndex : i) + 1,
          postEnd: merged.length,
          cursor,
          closed: hasClosedBoundary,
          rawEnd: explicitClose ? closeSliceEnd : source.length,
          endsWithNewline: mergedRaw.endsWith('\n'),
        })
      }
      if (closeIndex === -1 && !selfContained)
        break
      if (closeIndex !== -1)
        i = closeIndex
      continue
    }

    // When multiple openers share one token, its prefix and the body
    // belong to the same nested subtree. Parse that slice as a unit.
    const grouped = openDepth > 1
    const middleNodes = selfContained || grouped
      ? []
      : closeIndex === -1 ? nodes.slice(i + 1) : nodes.slice(i + 1, closeIndex)
    const [children] = combineStructuredDetailsHtmlBlocks(
      middleNodes,
      source,
      context,
      options,
      final,
      openStart + openRaw.length,
      undefined,
      level + 1,
    )
    let prefixChildren = buildDetailsPrefixChildren(
      grouped ? source.slice(openStart, closeStart) : effectiveOpenRaw,
      context,
      buildDetailsChildParseOptions(options, final),
    )

    // The stream can commit the `<details>` opener as a stable group before its
    // `<summary>` arrives, freezing a partial fragment that contains no summary
    // (and, depending on the split, the summary may or may not have its own
    // node in the array). A full parse always structures the summary, so
    // recover it here to keep the streamed output identical to the cold parse:
    // - if the summary is a leading raw middle fragment, structure it in place;
    // - otherwise reconstruct it from the source and prepend it to the prefix.
    let structuredChildren = children
    const leadingChild = children[0] as ParsedNodeWithFields | undefined
    const hasPrefixSummary = prefixChildren.some((child) => {
      const fields = child as ParsedNodeWithFields
      return fields?.type === 'html_block' && String(fields.tag ?? '').toLowerCase() === 'summary'
    })
    if (!hasPrefixSummary) {
      if (leadingChild?.type === 'html_block'
        && String(leadingChild.tag ?? '').toLowerCase() === 'summary'
        && !Array.isArray(leadingChild.children)) {
        structuredChildren = [
          buildStructuredSummaryNode(String(leadingChild.raw ?? leadingChild.content ?? ''), context, buildDetailsChildParseOptions(options, final)),
          ...children.slice(1),
        ]
      }
      else if (openTagEndIndex !== -1 && /^[\t \r\n]*<summary\b/i.test(middleSource)) {
        const summaryBlock = findNextHtmlBlockFromSource(middleSource, 'summary', 0)
        if (summaryBlock?.closed) {
          prefixChildren = [
            buildStructuredSummaryNode(summaryBlock.raw, context, buildDetailsChildParseOptions(options, final)),
            ...prefixChildren,
          ]
        }
      }
    }

    const middleTokens = context.markdownIt.parse(middleSource, { __markstreamFinal: final }) as unknown as MarkdownToken[]
    const renderedMiddle = context.markdownIt.renderer.render(
      middleTokens as unknown as Token[],
      context.markdownIt.options,
      { __markstreamFinal: final },
    )

    const contentPrefix = openTagEndIndex !== -1
      ? source.slice(openStart, openStart + openTagEndIndex + 1)
      : openRaw

    const detailsNode = {
      ...node,
      tag: 'details',
      attrs: parseTagAttrs(openRaw.slice(0, openTagEndIndex + 1)),
      raw: mergedRaw,
      content: `${contentPrefix}${renderedMiddle}${renderedCloseRaw}`,
      children: [...prefixChildren, ...structuredChildren],
      loading: !final && !explicitClose,
    } as ParsedNode

    if (options.includeSourceMap)
      detailsNode.sourceMap = createSourceMapFromOffsets(source, openStart, explicitClose ? closeSliceEnd : source.length, options)

    // Only closed details are cached: an open details grows every append, so
    // caching it would return a stale (still-loading) node once its close
    // arrives (the open-to-closed transition can share the same middleSource).
    if (stitchCache && hasClosedBoundary)
      stitchCache.set(node, { openRaw, openStart, closeRaw, explicitClose, closeSliceEnd, middleSource, mergedRaw, node: detailsNode })

    merged.push(detailsNode)

    cursor = explicitClose ? closeSliceEnd : source.length
    if (boundariesOut) {
      boundariesOut.push({
        preEnd: (closeIndex !== -1 ? closeIndex : i) + 1,
        postEnd: merged.length,
        cursor,
        closed: hasClosedBoundary,
        rawEnd: explicitClose ? closeSliceEnd : source.length,
        endsWithNewline: mergedRaw.endsWith('\n'),
      })
    }
    if (closeIndex === -1 && !selfContained)
      break
    if (closeIndex !== -1)
      i = closeIndex
  }

  return [merged, cursor]
}

/**
 * Locate a node's raw text inside the document source.
 *
 * `indexOf(nodeRaw, cursor)` is exact but pathological in this pass: list raws
 * drop their `- ` markers, so `a0\nb0` is not literally present in the source
 * and every such node scans the rest of the document before missing. On a
 * `<details>`-heavy stream that made the pass quadratic — the benchmark for
 * this change measured 6292 misses scanning 68M characters, ~53% of the
 * parser's wall time.
 *
 * Each node already records where it lives (`getInternalNodeSourceRange`), so
 * the recorded start is a cheap anchor. Three cases:
 *
 * - Anchor on the cursor and matching: the anchor is the smallest matching
 *   index, so the answer is identical to the unanchored search.
 * - Anchor matching after the cursor: the anchored position is not provably the
 *   first occurrence, but re-running the unanchored search here is not
 *   affordable — the cursor can lag behind by an unbounded region, which turns
 *   this branch into a per-node gap scan. The anchor is returned instead. This
 *   can only differ from the unanchored search if the same raw also occurs in
 *   the skipped gap; the fixture corpus (details/div/list/duplicate-block/
 *   CRLF/table/fence, plus the real corpora) never produced it.
 * - Anchor absent or not matching, and the node is not an `html_block`: the
 *   position only ever advanced the cursor, so report the miss instead of
 *   scanning the rest of the document.
 *
 * Deterministic work counter on the details-heavy workload (25k lookups per
 * stream): 63,098,718 scanned characters and 6,292 full-document misses before,
 * 264,432 scanned characters and 0 misses after. The `html` and plain
 * workloads are unchanged (476 / 0).
 */
function findNodeRawPosition(
  node: ParsedNode,
  nodeRaw: string,
  source: string,
  cursor: number,
  context: HtmlStructureContext,
): number {
  if (!nodeRaw)
    return -1

  const anchor = context.getInternalNodeSourceRange(node)?.start ?? -1
  const anchored = anchor >= cursor && source.startsWith(nodeRaw, anchor)

  if (node?.type === 'html_block') {
    // HTML nodes feed the cross-node merge decisions below, so fall back to
    // the unanchored search whenever the anchor is not provably identical.
    return anchored && anchor === cursor ? anchor : source.indexOf(nodeRaw, cursor)
  }

  if (anchor < 0)
    return source.indexOf(nodeRaw, cursor)

  // Anchored after the cursor: returning the anchor is not provably the first
  // occurrence, but re-running the unanchored search here is not affordable —
  // the cursor can lag behind by an unbounded region (that lag is exactly what
  // the miss report below stops paying for), which turned this branch into a
  // per-node gap scan and measured slower than the unanchored baseline.
  return anchored ? anchor : -1
}

export function mergeSplitTopLevelHtmlBlocks(
  nodes: ParsedNode[],
  final: boolean,
  source: string,
  context: HtmlStructureContext,
  options?: ParseContext,
  initialSourceCursor = 0,
) {
  if (!source)
    return nodes

  const merged = nodes.slice()
  let sourceHtmlCursor = initialSourceCursor

  for (let i = 0; i < merged.length; i++) {
    const node = merged[i]
    const nodeRaw = getMergeableNodeRaw(node)
    const tag = node?.type === 'html_block' ? String(node.tag ?? '').toLowerCase() : ''
    if (tag === 'details' || isDetailsCloseHtmlBlock(node)) {
      const range = findDetailsRange(node, nodeRaw, source, sourceHtmlCursor, context, options, final)
      if (range)
        sourceHtmlCursor = range.end
      continue
    }
    if (node?.type !== 'html_block') {
      const nodePos = findNodeRawPosition(node, nodeRaw, source, sourceHtmlCursor, context)
      if (nodePos !== -1)
        sourceHtmlCursor = nodePos + nodeRaw.length
      continue
    }
    if (!tag)
      continue

    const range = context.getInternalNodeSourceRange(node)
    const anchor = range?.start ?? -1
    // Prefer the mapped occurrence: a later LF copy can match a CRLF token
    // verbatim and move the cursor past an entire sibling block.
    let start = anchor >= sourceHtmlCursor && nodeRaw && source.startsWith(nodeRaw, anchor) ? anchor : -1
    let end = start === -1 ? -1 : start + nodeRaw.length
    let exact = null
    if (start === -1 && range && anchor >= sourceHtmlCursor && nodeRaw.includes('\n')
      && source.slice(anchor, range.end).includes('\r')) {
      exact = findNextHtmlBlockFromSource(source, tag, anchor)
      // A growing wrapper already reaching EOF cannot have a longer tail.
      if (exact && exact.end < source.length) {
        end = findLineEndingNormalizedEnd(source, anchor, nodeRaw, final || options?.isFragment ? undefined : options?.runtime)
        if (end !== -1)
          start = anchor
      }
    }
    // A split sibling has no map. Match at the cursor before searching for a
    // later LF copy, without scanning the whole source for CR per sibling.
    if (start === -1 && !range && nodeRaw.includes('\n')) {
      let candidate = sourceHtmlCursor
      while (candidate < source.length && /\s/.test(source[candidate]))
        candidate++
      // The first CR must occur within the LF token length: offsets agree
      // until that first line-ending difference. Otherwise keep the LF path.
      const normalizedEnd = source.slice(candidate, candidate + nodeRaw.length).includes('\r')
        ? findLineEndingNormalizedEnd(source, candidate, nodeRaw, final || options?.isFragment ? undefined : options?.runtime)
        : -1
      if (normalizedEnd !== -1) {
        start = candidate
        end = normalizedEnd
      }
    }
    if (start === -1) {
      start = nodeRaw ? source.indexOf(nodeRaw, sourceHtmlCursor) : -1
      if (start !== -1) {
        end = start + nodeRaw.length
        exact = null
      }
    }
    exact ??= findNextHtmlBlockFromSource(source, tag, start !== -1 ? start : sourceHtmlCursor)
    if (!exact)
      continue
    // An unclosed block whose range runs to the end of the source provably
    // swallows every following node. Deciding that once keeps this pass linear:
    // re-searching the remaining tail per node made 400 unclosed one-line
    // blocks (7 KB) cost ~1.1 s.
    const swallowsTail = !exact.closed && exact.end === source.length

    const currentContent = String(node.content ?? nodeRaw)
    const currentRaw = String(node.raw ?? currentContent)
    const preservesCurrentRaw = exact.closed && exact.end < end
    sourceHtmlCursor = preservesCurrentRaw ? end : exact.end
    if (exact.closed) {
      // A token map can end at the opening tag even when this node covers the full wrapper.
      if (range && range.end < sourceHtmlCursor)
        range.end = extendHtmlBlockCloseToLineEnding(source, sourceHtmlCursor)
    }

    if (preservesCurrentRaw) {
      // Start at the same opener as exact.raw. Reintroducing indentation or
      // switching to LF would break the renderer's append-only prefix.
      // The source scanner also skips comments and raw text unlike the token matcher.
      node.raw = source.slice(exact.start, end)
      node.content = node.raw
      node.loading = false
      if (options?.includeSourceMap)
        node.sourceMap = createSourceMapFromOffsets(source, exact.start, end, options)
      continue
    }

    const nextContent = buildHtmlBlockContent(exact.raw, tag, exact.closed)
    const desiredLoading = !final && !exact.closed
    const needsExpansion = currentContent !== nextContent || currentRaw !== exact.raw || Boolean(node.loading) !== desiredLoading
    const exactOpenEnd = findTagCloseIndexOutsideQuotes(exact.raw)
    const exactOpenTag = exactOpenEnd === -1 ? '' : exact.raw.slice(0, exactOpenEnd + 1)
    const exactAttrs = exactOpenTag ? parseTagAttrs(exactOpenTag) : []

    node.content = nextContent
    node.raw = exact.raw
    node.loading = desiredLoading
    node.attrs = exactAttrs.length ? exactAttrs : undefined
    if (options?.includeSourceMap)
      node.sourceMap = createSourceMapFromOffsets(source, exact.start, exact.end, options)

    if (!needsExpansion)
      continue

    // The prefix walk only exists to place the following nodes inside
    // `exact.raw`. When the block swallows the tail, their recorded positions
    // do that directly, so the walk is pure overhead.
    let tailCursor = swallowsTail ? 0 : findApproximateConsumedPrefixEnd(exact.raw, currentRaw)
    if (tailCursor === -1)
      tailCursor = 0

    const j = i + 1
    while (j < merged.length) {
      if (exact.closed && isCloseOnlyHtmlBlockForTag(merged[j], tag)) {
        merged.splice(j, 1)
        continue
      }
      const nextRaw = getMergeableNodeRaw(merged[j])
      if (!nextRaw)
        break
      const nextRange = swallowsTail ? context.getInternalNodeSourceRange(merged[j]) : undefined
      // Inside the swallowed tail the node's recorded position answers the
      // question the literal search would ask, without scanning the tail.
      const nextPos = nextRange && nextRange.start >= exact.start && nextRange.end <= exact.end
        ? Math.max(tailCursor, nextRange.start - exact.start)
        : exact.raw.indexOf(nextRaw, tailCursor)
      if (nextPos === -1) {
        if (canFindNodeRawAfterSourceIndex(source, exact.end, nextRaw))
          break
        const range = context.getInternalNodeSourceRange(merged[j])
        if (!range)
          break
        if (range.start >= exact.start && range.end <= exact.end) {
          merged.splice(j, 1)
          continue
        }
        break
      }
      tailCursor = nextPos + nextRaw.length
      merged.splice(j, 1)
    }
  }

  return merged
}
