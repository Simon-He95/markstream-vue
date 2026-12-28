import type { Token } from '../../markdown-it-types'
import type { MarkdownToken, ParsedNode, ParseOptions } from '../../types'
import type { ParseContext } from '../parse-context'
import type { ParserRuntime, StructuredStreamRuntimeState } from '../runtime'
import { normalizeCustomHtmlTags } from '../../customHtmlTags'
import { isCacheStableLinkValidator, readSyntheticLinkOrigin } from '../../plugins/linkTokenMetadata'
import { getTopLevelStreamParseMode, shouldUseTopLevelStreamParse } from '../streaming/tokenizer'

interface ReusableTopLevelTokenGroups {
  mixed: boolean
  starts: number[]
}

interface StructuredNodeReuseCallbacks {
  processTokens: (tokens: MarkdownToken[], options: ParseContext) => ParsedNode[]
  recordReusedTopLevelNodes?: (count: number) => void
}

const REUSABLE_INLINE_TOKEN_TYPES = new Set([
  'code_inline',
  'em_close',
  'em_open',
  'emoji',
  'hardbreak',
  'html_block',
  'html_inline',
  'image',
  'ins_close',
  'ins_open',
  'link',
  'link_close',
  'link_open',
  'mark_close',
  'mark_open',
  'math_inline',
  's_close',
  's_open',
  'softbreak',
  'strong_close',
  'strong_open',
  'sub',
  'sup',
  'text',
])
const REUSABLE_TOP_LEVEL_PAIRED_TOKEN_TYPES = new Map([
  ['paragraph_open', 'paragraph_close'],
  ['heading_open', 'heading_close'],
  ['bullet_list_open', 'bullet_list_close'],
  ['ordered_list_open', 'ordered_list_close'],
  ['blockquote_open', 'blockquote_close'],
  ['table_open', 'table_close'],
])
const REUSABLE_TOP_LEVEL_SINGLE_TOKEN_TYPES = new Set([
  'code_block',
  'fence',
  'hr',
  'html_block',
  'inline',
  'math_block',
])

const FINAL_INVARIANT_BLOCK_TOKENS = new Set([
  'paragraph_open',
  'paragraph_close',
  'heading_open',
  'heading_close',
  'bullet_list_open',
  'bullet_list_close',
  'ordered_list_open',
  'ordered_list_close',
  'list_item_open',
  'list_item_close',
  'blockquote_open',
  'blockquote_close',
])

const FINAL_UNSAFE_INLINE_TEXT_RE = /[\\`*_~[\]]|<[a-z/!?]|\$(?!\d)|\(\s*$/i

export function hasNoLoadingDescendants(node: ParsedNode | undefined): boolean {
  if (!node || typeof node !== 'object')
    return true
  const fields = node as ParsedNode & {
    loading?: boolean
    children?: ParsedNode[]
    items?: ParsedNode[]
    rows?: ParsedNode[]
    header?: ParsedNode
    cells?: ParsedNode[]
  }
  if (fields.loading === true)
    return false
  if (Array.isArray(fields.children)) {
    for (let i = 0; i < fields.children.length; i++) {
      if (!hasNoLoadingDescendants(fields.children[i]))
        return false
    }
  }
  if (Array.isArray(fields.items)) {
    for (let i = 0; i < fields.items.length; i++) {
      if (!hasNoLoadingDescendants(fields.items[i]))
        return false
    }
  }
  if (Array.isArray(fields.rows)) {
    for (let i = 0; i < fields.rows.length; i++) {
      if (!hasNoLoadingDescendants(fields.rows[i]))
        return false
    }
  }
  if (fields.header && !hasNoLoadingDescendants(fields.header))
    return false
  if (Array.isArray(fields.cells)) {
    for (let i = 0; i < fields.cells.length; i++) {
      if (!hasNoLoadingDescendants(fields.cells[i]))
        return false
    }
  }
  return true
}

function areInlineTokenChildrenFinalInvariant(
  children: MarkdownToken[] | null | undefined,
  allowHtmlBlockLoading = false,
): boolean {
  if (!Array.isArray(children))
    return true
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (!child)
      continue
    if ((child as { loading?: boolean }).loading === true && !(allowHtmlBlockLoading && child.type === 'html_block'))
      return false
    if (child.meta?.unclosed === true)
      return false
    if (child.type === 'text') {
      const content = String(child.content ?? '')
      if (FINAL_UNSAFE_INLINE_TEXT_RE.test(content))
        return false
    }
    else if (child.type === 'html_inline') {
      const content = String(child.content ?? '')
      if (!content.includes('>'))
        return false
    }
    else if (child.type === 'link') {
      const origin = readSyntheticLinkOrigin(child)
      if (origin !== 'explicit' && origin !== 'linkify' && origin !== 'autolink')
        return false
    }
    if (Array.isArray(child.children) && !areInlineTokenChildrenFinalInvariant(child.children as MarkdownToken[], allowHtmlBlockLoading))
      return false
  }
  return true
}

export function areTokensFinalInvariant(
  tokens: ReadonlyArray<Token | MarkdownToken>,
  start: number,
  end: number,
  allowHtmlBlockLoading = false,
): boolean {
  for (let i = start; i < end; i++) {
    const token = tokens[i] as MarkdownToken | undefined
    if (!token)
      continue
    if (token.loading === true && !(allowHtmlBlockLoading && token.type === 'html_block'))
      return false
    if (token.meta?.unclosed === true)
      return false
    if (token.type === 'inline') {
      if (!areInlineTokenChildrenFinalInvariant(token.children as MarkdownToken[] | null, allowHtmlBlockLoading))
        return false
    }
  }
  return true
}

export function reuseFinalizedStreamNodes(runtime: ParserRuntime, source: string, options: ParseContext) {
  const previous = runtime.structuredStream
  if (!previous || options.final !== true || options.isFragment
    || options.reuseStableTopLevelNodes !== true
    || options.preTransformTokens || options.postTransformTokens || options.postTransformNodes
    || options.customHtmlTags?.length || options.includeSourceMap
    || (runtime.markdownIt as unknown as Record<string, unknown>).__markstreamHasCustomParserExtensions
    || runtime.safeMarkdown?.source !== source || runtime.safeMarkdown.safeMarkdown !== source
    || previous.source !== source) {
    return undefined
  }

  // Only reuse syntax whose final form is proven by the tokenizer. Literal
  // recovery markers, HTML, math, tables and extensions need the full final pass.
  for (const token of previous.tokens) {
    if (FINAL_INVARIANT_BLOCK_TOKENS.has(token.type))
      continue
    if (token.type !== 'inline' || !Array.isArray(token.children))
      return undefined
    let reconstructed = ''
    for (const child of token.children) {
      if (child.type === 'text') {
        if (typeof child.content !== 'string')
          return undefined
        if (/[\\`*_[\]$<>|]|~~/.test(child.content) || /\(\s*$/.test(child.content))
          return undefined
        reconstructed += child.content
      }
      else if (child.type === 'softbreak') {
        reconstructed += '\n'
      }
      else if (child.type === 'code_inline') {
        if (!child.markup)
          return undefined
        reconstructed += child.markup + child.content + child.markup
      }
      else if (child.type === 'strong_open' || child.type === 'strong_close'
        || child.type === 'em_open' || child.type === 'em_close') {
        reconstructed += child.markup
      }
      else {
        return undefined
      }
    }
    if (reconstructed !== token.content)
      return undefined
  }
  return previous.nodes
}

function hasOnlyReusableInlineTokens(tokens: MarkdownToken[], validateLink: ParseOptions['validateLink']): boolean {
  return tokens.every((token) => {
    if (!REUSABLE_INLINE_TOKEN_TYPES.has(token.type))
      return false
    if (
      (token.type === 'link' || token.type === 'link_open' || token.type === 'link_close')
      && !isCacheStableLinkValidator(validateLink)
    ) {
      return false
    }
    if (token.type === 'link') {
      // fixLinkTokens emits `link` single tokens with a recorded origin.
      // explicit/linkify/autolink origins produce nodes deterministically
      // from the token + its inline group (recovery paths are group-local);
      // `recovery` tokens are emitted for broken streaming link tails and
      // stay excluded.
      const origin = readSyntheticLinkOrigin(token)
      if (origin !== 'explicit' && origin !== 'linkify' && origin !== 'autolink')
        return false
    }
    if (token.type === 'link_open' || token.type === 'link_close') {
      // Explicit links carry an empty markup. markdown-it linkify emits
      // `link_open`/`link_close` pairs with markup `linkify`/`autolink`;
      // their node output is deterministic given the token, and the tail
      // re-parse restores the linkify demotion context at the reused prefix
      // boundary, so these pairs are safe to reuse.
      const markup = token.markup ?? ''
      if (markup !== '' && markup !== 'linkify' && markup !== 'autolink')
        return false
    }

    const children = token.children as MarkdownToken[] | null
    return !Array.isArray(children) || hasOnlyReusableInlineTokens(children, validateLink)
  })
}

function getReusableTopLevelPairedCloseType(tokenType: string) {
  const known = REUSABLE_TOP_LEVEL_PAIRED_TOKEN_TYPES.get(tokenType)
  if (known)
    return known

  // markdown-it-container emits `container_<kind>_open` / `container_<kind>_close`
  // at level 0 for every registered container name. The node output is a pure
  // function of the token pair (attrs/info + children), so these groups are as
  // reusable as the statically known pairs.
  const containerMatch = /^container_(.+)_open$/.exec(tokenType)
  return containerMatch ? `container_${containerMatch[1]}_close` : undefined
}

/**
 * Compute reusable top-level token groups. With `startIndex > 0` the prefix is
 * assumed to have been validated on a previous call (the caller only does this
 * when the token array identity proves the prefix is unchanged), so only the
 * tail tokens are scanned.
 */
function getReusableTopLevelTokenGroups(
  tokens: MarkdownToken[],
  validateLink: ParseOptions['validateLink'],
  startIndex = 0,
): ReusableTopLevelTokenGroups | null {
  const groupStarts: number[] = []
  let mixed = false
  let index = startIndex

  while (index < tokens.length) {
    const token = tokens[index]
    if (!token || token.level !== 0)
      return null

    const closeType = getReusableTopLevelPairedCloseType(token.type)
    let groupEnd = index + 1

    if (closeType) {
      if (token.nesting !== 1)
        return null

      while (groupEnd < tokens.length) {
        const current = tokens[groupEnd]
        if (current.level === 0) {
          if (current.type !== closeType || current.nesting !== -1)
            return null
          groupEnd++
          break
        }
        groupEnd++
      }

      if (tokens[groupEnd - 1]?.type !== closeType)
        return null

      if (token.type === 'paragraph_open' || token.type === 'heading_open') {
        if (groupEnd !== index + 3 || tokens[index + 1]?.type !== 'inline')
          return null
      }
      else {
        mixed = true
      }
    }
    else if (REUSABLE_TOP_LEVEL_SINGLE_TOKEN_TYPES.has(token.type)) {
      if (token.nesting !== 0)
        return null
      mixed = true
    }
    else {
      return null
    }

    for (let tokenIndex = index; tokenIndex < groupEnd; tokenIndex++) {
      const current = tokens[tokenIndex]
      if (current.type !== 'inline')
        continue
      const children = current.children as MarkdownToken[] | null
      if (!Array.isArray(children) || !hasOnlyReusableInlineTokens(children, validateLink))
        return null
    }

    groupStarts.push(index)
    index = groupEnd
  }

  return {
    mixed,
    starts: groupStarts,
  }
}

function sourceEndsWithBlankLine(source: string) {
  let index = source.length - 1
  while (source.charCodeAt(index) === 32 || source.charCodeAt(index) === 9)
    index--
  if (source.charCodeAt(index--) !== 10)
    return false
  if (source.charCodeAt(index) === 13)
    index--
  while (source.charCodeAt(index) === 32 || source.charCodeAt(index) === 9)
    index--
  return source.charCodeAt(index) === 10
}

export function canReuseStructuredStreamNodes(options: ParseOptions) {
  return options.reuseStableTopLevelNodes === true
    && options.final !== true
    && !options.preTransformTokens
    && !options.postTransformTokens
    && !options.postTransformNodes
    && options.includeSourceMap !== true
}

function sameReferenceDefinitions(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
) {
  if (left === right)
    return true
  if (!left && !right)
    return true
  const leftKeys = left ? Object.keys(left) : []
  const rightKeys = right ? Object.keys(right) : []
  if (leftKeys.length !== rightKeys.length)
    return false
  for (let i = 0; i < leftKeys.length; i++) {
    const key = leftKeys[i]!
    const leftVal = left?.[key] as { href?: string, title?: string } | undefined
    const rightVal = right?.[key] as { href?: string, title?: string } | undefined
    if (leftVal === rightVal)
      continue
    if (!leftVal || !rightVal || leftVal.href !== rightVal.href || leftVal.title !== rightVal.title)
      return false
  }
  return true
}

function isUnclosedCustomTagNode(node: ParsedNode | undefined, customTagSet: Set<string>) {
  if (!node)
    return false
  const fields = node as ParsedNode & { loading?: boolean }
  return fields.loading === true && customTagSet.has(String(node.type ?? '').toLowerCase())
}

function sameTokenMap(left: Token | MarkdownToken | undefined, right: Token | MarkdownToken | undefined) {
  const leftMap = left?.map
  const rightMap = right?.map

  if (leftMap === rightMap)
    return true

  if (!Array.isArray(leftMap) || !Array.isArray(rightMap))
    return false

  return leftMap.length === rightMap.length
    && leftMap.every((value, index) => value === rightMap[index])
}

function sameTokenAttrs(left: Token | MarkdownToken | undefined, right: Token | MarkdownToken | undefined) {
  const leftAttrs = left?.attrs
  const rightAttrs = right?.attrs

  if (leftAttrs === rightAttrs)
    return true

  if (!Array.isArray(leftAttrs) || !Array.isArray(rightAttrs))
    return false

  if (leftAttrs.length !== rightAttrs.length)
    return false

  for (let index = 0; index < leftAttrs.length; index++) {
    const leftAttr = leftAttrs[index]
    const rightAttr = rightAttrs[index]
    if (leftAttr[0] !== rightAttr[0] || leftAttr[1] !== rightAttr[1])
      return false
  }

  return true
}

/**
 * Shape equality for reuse-boundary tokens, used when the stream parser
 * recreates prefix tokens after a full re-parse or a container tail merge
 * (identity comparison fails because the tokens are new objects).
 *
 * Correctness rests on markdown-it tokenization being a deterministic
 * function of the source text: identical source in the stream re-parse
 * yields tokens with identical shape INCLUDING fields not compared here
 * (children, meta, interior group tokens). The shape fallback therefore
 * never detects a change that identity comparison would have caught; it
 * only re-admits groups whose source provably did not change (interior
 * groups never receive appended content). `level` is compared because a
 * re-parsed boundary token at a different nesting depth cannot be the
 * same group.
 */
function isSameTokenShapeForReuse(left: Token | MarkdownToken | undefined, right: Token | MarkdownToken | undefined) {
  return !!left
    && !!right
    && left.type === right.type
    && left.tag === right.tag
    && left.nesting === right.nesting
    && left.level === right.level
    && left.markup === right.markup
    && left.content === right.content
    && left.info === right.info
    && sameTokenMap(left, right)
    && sameTokenAttrs(left, right)
}

function updateStructuredStreamCache(
  runtime: ParserRuntime,
  source: string,
  tokens: MarkdownToken[],
  groups: ReusableTopLevelTokenGroups,
  nodes: ParsedNode[],
  options: ParseContext,
  linkifyDemotionContexts?: ParseContext['linkifyDemotionResultContexts'],
  linkifyDemotionContextOffset = 0,
  fallbackLinkifyDemotionContext?: ParseContext['linkifyDemotionSeedContext'],
  reusedBoundaryPrefixCount = 0,
  previousBoundaries?: StructuredStreamRuntimeState['groupBoundaries'],
  previousContexts?: StructuredStreamRuntimeState['contexts'],
  previousCustomHtmlBlockCursors?: StructuredStreamRuntimeState['customHtmlBlockCursors'],
) {
  const groupStarts = groups.starts
  if (groupStarts.length === 0 || nodes.length !== groupStarts.length) {
    runtime.structuredStream = undefined
    return
  }

  const totalGroups = groupStarts.length
  const copyCount = previousBoundaries
    ? Math.min(reusedBoundaryPrefixCount, previousBoundaries.length, totalGroups)
    : 0
  let groupBoundaries: StructuredStreamRuntimeState['groupBoundaries']
  if (previousBoundaries && copyCount > 0) {
    groupBoundaries = previousBoundaries
    groupBoundaries.length = copyCount
  }
  else {
    groupBoundaries = new Array<StructuredStreamRuntimeState['groupBoundaries'][number]>(totalGroups)
  }
  for (let index = copyCount; index < totalGroups; index++) {
    const start = groupStarts[index]!
    const end = groupStarts[index + 1] ?? tokens.length
    groupBoundaries[index] = {
      firstToken: tokens[start],
      lastToken: tokens[end - 1],
      tokenCount: end - start,
    }
  }

  const contextCopyCount = previousContexts
    ? Math.min(copyCount, previousContexts.length, totalGroups)
    : 0
  let contexts: NonNullable<StructuredStreamRuntimeState['contexts']>
  if (previousContexts && contextCopyCount > 0) {
    contexts = previousContexts
    contexts.length = contextCopyCount
  }
  else {
    contexts = new Array<NonNullable<StructuredStreamRuntimeState['contexts']>[number]>(totalGroups)
  }
  for (let index = contextCopyCount; index < totalGroups; index++) {
    const localIdx = index - linkifyDemotionContextOffset
    contexts[index] = localIdx >= 0 ? linkifyDemotionContexts?.[localIdx] : fallbackLinkifyDemotionContext
  }

  const customHtmlTagsKey = (options.customHtmlTags ?? []).join('\0')
  let customHtmlBlockCursors: number[] | undefined
  if (customHtmlTagsKey) {
    const tailCursors = runtime.lastProcessCustomHtmlBlockCursors
    if (tailCursors && tailCursors.length === totalGroups - linkifyDemotionContextOffset) {
      const cursorCopyCount = previousCustomHtmlBlockCursors
        ? Math.min(copyCount, previousCustomHtmlBlockCursors.length, totalGroups)
        : 0
      if (previousCustomHtmlBlockCursors && cursorCopyCount > 0) {
        customHtmlBlockCursors = previousCustomHtmlBlockCursors
        customHtmlBlockCursors.length = cursorCopyCount
      }
      else {
        customHtmlBlockCursors = new Array<number>(totalGroups)
      }
      for (let index = cursorCopyCount; index < totalGroups; index++) {
        const localIdx = index - linkifyDemotionContextOffset
        customHtmlBlockCursors[index] = localIdx >= 0 ? (tailCursors[localIdx] ?? 0) : 0
      }
    }
  }

  let stableGroupCount = groups.mixed
    ? Math.max(0, groupStarts.length - 1)
    : sourceEndsWithBlankLine(source) ? groupStarts.length : Math.max(0, groupStarts.length - 1)

  if (customHtmlTagsKey && stableGroupCount > copyCount) {
    const normalizedTags = normalizeCustomHtmlTags(options.customHtmlTags)
    if (normalizedTags.length > 0) {
      const customTagSet = new Set(normalizedTags)
      for (let index = copyCount; index < stableGroupCount; index++) {
        if (isUnclosedCustomTagNode(nodes[index], customTagSet)) {
          stableGroupCount = index
          break
        }
      }
    }
  }

  const linkifyDemotionContext = stableGroupCount > 0
    ? contexts[stableGroupCount - 1]
    : fallbackLinkifyDemotionContext

  runtime.structuredStream = {
    groupBoundaries,
    groupStarts,
    tokenCount: tokens.length,
    tokens,
    mixed: groups.mixed,
    source,
    nodes,
    hasTopLevelHtml: runtime.chunkUpdate
      ? nodes.some(node => node.type === 'html_block')
      : undefined,
    contexts,
    customHtmlBlockCursors,
    customHtmlTags: customHtmlTagsKey,
    referenceDefinitions: options.referenceDefinitions,
    hasReferences: Boolean(options.referenceDefinitions && Object.keys(options.referenceDefinitions).length > 0),
    linkifyDemotionContext,
    stableGroupCount,
    requireClosingStrong: options.requireClosingStrong,
    validateLink: options.validateLink,
  }
}

function hasStableStructuredStreamGroupBoundaries(
  previous: StructuredStreamRuntimeState,
  tokens: MarkdownToken[],
  groupStarts: number[],
  stableGroupCount: number,
) {
  // The caller excludes groups touched by in-place tail edits before this fast path.
  if (previous.tokens === tokens)
    return true

  const lastGroupIndex = groupStarts.length - 1
  for (let index = 0; index < stableGroupCount; index++) {
    const start = groupStarts[index]
    const end = groupStarts[index + 1] ?? tokens.length
    const boundary = previous.groupBoundaries[index]
    if (
      !boundary
      || boundary.tokenCount !== end - start
    ) {
      return false
    }
    const identical = boundary.firstToken === tokens[start]
      && boundary.lastToken === tokens[end - 1]
    if (identical)
      continue
    // The stream parser can recreate prefix tokens on a full re-parse or a
    // container tail merge. A deterministic re-parse of unchanged source
    // produces shape-equal tokens, so boundary shape equality proves the
    // group content is unchanged — EXCEPT for the last group, which may
    // legitimately gain new content while its boundary tokens keep the same
    // shape (e.g. a tail merge that recreates the open/close pair). Interior
    // groups can never receive appended content, so shape fallback is safe
    // only below the last group.
    if (index >= lastGroupIndex || !isSameTokenShapeForReuse(boundary.firstToken, tokens[start])
      || !isSameTokenShapeForReuse(boundary.lastToken, tokens[end - 1])) {
      return false
    }
  }

  return true
}

export function processTopLevelTokensWithReuse(
  runtime: ParserRuntime,
  source: string,
  tokens: MarkdownToken[],
  options: ParseContext,
  callbacks: StructuredNodeReuseCallbacks,
) {
  const structuredReuseDisabled = options.disableStructuredReuse
  const reuseEnabled = shouldUseTopLevelStreamParse(runtime, options)
    && canReuseStructuredStreamNodes(options)

  // Reset the reuse-tail marker only for top-level parses: fragment parses
  // (details/div children) run with the same runtime and must not clobber the
  // outer document's marker, which the html passes consult while stitching.
  if (!options.isFragment)
    runtime.structuredReuseTailStart = undefined

  if (!reuseEnabled) {
    // Fragment parses (e.g. children of <details>/custom html blocks) run with
    // the same md instance and must not evict the top-level document's
    // structured reuse cache.
    if (!structuredReuseDisabled)
      runtime.structuredStream = undefined
    return callbacks.processTokens(tokens, options)
  }

  if (structuredReuseDisabled)
    return callbacks.processTokens(tokens, options)

  const previous = runtime.structuredStream
  const update = runtime.chunkUpdate
  if (update && previous?.contexts && !previous.hasTopLevelHtml
    && previous.tokens === tokens && update.tokenStart > 0) {
    let stableGroups = previous.groupStarts.length
    while (stableGroups > 0 && previous.groupStarts[stableGroups - 1]! >= update.tokenStart)
      stableGroups--
    if (stableGroups > 0 && update.tokenStart < previous.tokenCount
      && previous.groupStarts[stableGroups] !== update.tokenStart) {
      stableGroups--
    }
    const tailStart = previous.groupStarts[stableGroups] ?? update.tokenStart
    const groups = getReusableTopLevelTokenGroups(tokens, options.validateLink, tailStart)
    if (groups) {
      const tailOptions = {
        ...options,
        linkifyDemotionSeedContext: previous.contexts[stableGroups - 1],
      }
      const tailNodes = callbacks.processTokens(tokens.slice(tailStart), tailOptions)
      const contexts = tailOptions.linkifyDemotionResultContexts
      if (tailNodes.length === groups.starts.length && contexts
        && !tailNodes.some(node => node.type === 'html_block')) {
        previous.nodes.length = stableGroups
        previous.groupStarts.length = stableGroups
        previous.contexts.length = stableGroups
        for (const node of tailNodes)
          previous.nodes.push(node)
        for (const start of groups.starts)
          previous.groupStarts.push(start)
        for (const context of contexts)
          previous.contexts.push(context)
        previous.tokenCount = tokens.length
        previous.source = source
        update.start = stableGroups
        return previous.nodes
      }
    }
  }

  // A reset or unsupported tail requires a full snapshot, including HTML processing.
  if (update) {
    const groups = getReusableTopLevelTokenGroups(tokens, options.validateLink)
    const result = callbacks.processTokens(tokens, options)
    if (groups)
      updateStructuredStreamCache(runtime, source, tokens, groups, result, options, options.linkifyDemotionResultContexts)
    else
      runtime.structuredStream = undefined
    return result
  }
  const mode = getTopLevelStreamParseMode(runtime)
  // markdown-it-ts (and our slice tokenizers) return the SAME cached token
  // array across append/tail parses, so array identity proves the untouched
  // prefix is unchanged without re-scanning prefix tokens.
  const sameTokenArray = !!previous
    && (mode === 'append' || mode === 'tail')
    && tokens === previous.tokens
  const prefixUnchanged = sameTokenArray
    && previous.tokenCount !== undefined
    && previous.tokenCount <= tokens.length

  let groups: ReusableTopLevelTokenGroups | null
  if (prefixUnchanged) {
    // Incremental scan: prefix groups were validated on the previous call and
    // the token array identity guarantees they are unchanged, so only the new
    // tail tokens need scanning. When a growing multi-token block (e.g. a list
    // or table) spans across `previous.tokenCount`, fall back to scanning from
    // the first group touched by `lastTokenizerTokenStart` rather than token 0.
    const tailGroups = getReusableTopLevelTokenGroups(tokens, options.validateLink, previous.tokenCount)
    if (tailGroups) {
      groups = {
        starts: previous.groupStarts.concat(tailGroups.starts),
        mixed: previous.mixed || tailGroups.mixed,
      }
    }
    else {
      const tokenStart = runtime.lastTokenizerTokenStart ?? 0
      let untouchedGroups = 0
      if (tokenStart > 0 && previous.groupStarts.length > 0) {
        untouchedGroups = previous.groupStarts.length
        while (untouchedGroups > 0 && previous.groupStarts[untouchedGroups - 1]! >= tokenStart)
          untouchedGroups--
        if (untouchedGroups > 0 && tokenStart < previous.tokenCount
          && previous.groupStarts[untouchedGroups] !== tokenStart) {
          untouchedGroups--
        }
      }
      if (untouchedGroups > 0) {
        const scanFrom = previous.groupStarts[untouchedGroups] ?? tokenStart
        const dirtyGroups = getReusableTopLevelTokenGroups(tokens, options.validateLink, scanFrom)
        groups = dirtyGroups
          ? {
              starts: previous.groupStarts.slice(0, untouchedGroups).concat(dirtyGroups.starts),
              mixed: previous.mixed || dirtyGroups.mixed,
            }
          : null
      }
      else {
        groups = getReusableTopLevelTokenGroups(tokens, options.validateLink)
      }
    }
  }
  else if (
    sameTokenArray
    && runtime.lastTokenizerTokenStart != null
    && runtime.lastTokenizerTokenStart > 0
    && runtime.lastTokenizerTokenStart <= tokens.length
    && previous.groupStarts.length > 0
  ) {
    const tokenStart = runtime.lastTokenizerTokenStart
    let untouchedGroups = previous.groupStarts.length
    while (untouchedGroups > 0 && previous.groupStarts[untouchedGroups - 1]! >= tokenStart)
      untouchedGroups--
    if (untouchedGroups > 0 && tokenStart < previous.tokenCount
      && previous.groupStarts[untouchedGroups] !== tokenStart) {
      untouchedGroups--
    }
    if (untouchedGroups > 0) {
      const scanFrom = previous.groupStarts[untouchedGroups] ?? tokenStart
      const dirtyGroups = getReusableTopLevelTokenGroups(tokens, options.validateLink, scanFrom)
      groups = dirtyGroups
        ? {
            starts: previous.groupStarts.slice(0, untouchedGroups).concat(dirtyGroups.starts),
            mixed: previous.mixed || dirtyGroups.mixed,
          }
        : null
    }
    else {
      groups = getReusableTopLevelTokenGroups(tokens, options.validateLink)
    }
  }
  else {
    groups = getReusableTopLevelTokenGroups(tokens, options.validateLink)
  }
  if (!groups) {
    runtime.structuredStream = undefined
    return callbacks.processTokens(tokens, options)
  }

  const groupStarts = groups.starts
  const customHtmlTagsKey = (options.customHtmlTags ?? []).join('\0')
  const isIncrementalMode = mode === 'append' || mode === 'tail'
  const isShapeReusableFallbackMode = (mode === 'full' || mode === 'sync')
    && !!previous
    && !runtime.tokenizerHasFootnoteSyntax
    && !source.includes(']:', Math.max(0, previous.source.length - 1))
    && sameReferenceDefinitions(previous.referenceDefinitions, options.referenceDefinitions)

  let effectiveStableGroupCount = previous && groups.mixed
    ? Math.min(previous.stableGroupCount, Math.max(0, previous.groupBoundaries.length - 1))
    : previous?.stableGroupCount ?? 0

  // A slice tokenizer can replace a trailing rule in place and merge it into
  // the preceding block (e.g. `* **` becomes `* **bold**`).
  if (sameTokenArray && effectiveStableGroupCount > 0
    && previous.groupBoundaries[effectiveStableGroupCount]?.firstToken?.type === 'hr'
    && previous.groupBoundaries[effectiveStableGroupCount - 1]?.lastToken !== tokens[previous.groupStarts[effectiveStableGroupCount]! - 1]) {
    effectiveStableGroupCount--
  }

  if (isShapeReusableFallbackMode && !isIncrementalMode)
    effectiveStableGroupCount = Math.min(effectiveStableGroupCount, Math.max(0, groupStarts.length - 1))

  if (
    previous
    && effectiveStableGroupCount > 0
    && previous.customHtmlTags === customHtmlTagsKey
    && previous.requireClosingStrong === options.requireClosingStrong
    && previous.validateLink === options.validateLink
    && runtime.sourceExtends(previous.source, source)
    && groupStarts.length >= effectiveStableGroupCount
    && (isIncrementalMode || isShapeReusableFallbackMode)
  ) {
    let seedCustomHtmlBlockCursor = 0
    if (customHtmlTagsKey) {
      if (!previous.customHtmlBlockCursors) {
        effectiveStableGroupCount = 0
      }
      else {
        while (effectiveStableGroupCount > 0) {
          seedCustomHtmlBlockCursor = previous.customHtmlBlockCursors[effectiveStableGroupCount - 1] ?? 0
          if (seedCustomHtmlBlockCursor <= 0 || effectiveStableGroupCount >= groupStarts.length)
            break
          const tailToken = tokens[groupStarts[effectiveStableGroupCount]]
          const tailStartLine = tailToken?.map?.[0]
          const tailSourceOffset = typeof tailStartLine === 'number'
            ? options.sourceLineOffsets?.[tailStartLine]
            : undefined
          if (tailSourceOffset !== undefined && tailSourceOffset >= seedCustomHtmlBlockCursor)
            break
          effectiveStableGroupCount--
        }
      }
    }

    if (
      effectiveStableGroupCount > 0
      && hasStableStructuredStreamGroupBoundaries(previous, tokens, groupStarts, effectiveStableGroupCount)
    ) {
      const tailStart = groupStarts[effectiveStableGroupCount] ?? tokens.length
      const seedLinkifyContext = effectiveStableGroupCount > 0
        ? (previous.contexts?.[effectiveStableGroupCount - 1] ?? previous.linkifyDemotionContext)
        : undefined
      const tailOptions = {
        ...options,
        customHtmlBlockCursor: seedCustomHtmlBlockCursor,
        linkifyDemotionSeedContext: seedLinkifyContext,
      } as ParseContext
      const tailNodes = callbacks.processTokens(tokens.slice(tailStart), tailOptions)
      const expectedTailNodes = groupStarts.length - effectiveStableGroupCount

      if (tailNodes.length === expectedTailNodes) {
        const result = previous.nodes.slice(0, effectiveStableGroupCount).concat(tailNodes)
        runtime.structuredReuseTailStart = effectiveStableGroupCount
        callbacks.recordReusedTopLevelNodes?.(effectiveStableGroupCount)
        updateStructuredStreamCache(
          runtime,
          source,
          tokens,
          groups,
          result,
          options,
          tailOptions.linkifyDemotionResultContexts,
          effectiveStableGroupCount,
          seedLinkifyContext,
          effectiveStableGroupCount,
          previous.groupBoundaries,
          previous.contexts,
          previous.customHtmlBlockCursors,
        )
        return result
      }
    }
  }

  const result = callbacks.processTokens(tokens, options)
  updateStructuredStreamCache(runtime, source, tokens, groups, result, options, options.linkifyDemotionResultContexts)
  return result
}
