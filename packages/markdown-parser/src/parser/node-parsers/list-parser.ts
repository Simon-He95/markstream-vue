import type {
  ListItemNode,
  ListNode,
  MarkdownToken,
  ParsedNode,
  ParseOptions,
} from '../../types'
import type { ParseInlineTokensFn } from '../inline-parsers/inline-parser-types'
import type { LinkifyDemotionContext } from '../linkifyHeuristics'
import { isCacheStableLinkValidator } from '../../plugins/linkTokenMetadata'
import { createLinkifyDemotionContextTracker } from '../linkifyHeuristics'
import { applyNodeSourceMap } from '../node-source-map'
import { isParseContext } from '../parse-context'
import { cloneTokenWithMutableChildren } from '../token-copy'
import { parseCommonBlockToken } from './block-token-parser'
import { parseBlockquote } from './blockquote-parser'
import { containerTokenHandlers } from './container-token-handlers'
import { parseNestedHtml } from './nested-html-parser'

function linkifyContextToMask(context?: LinkifyDemotionContext): number {
  if (!context)
    return 0
  return (context.filename ? 1 : 0) | (context.explicitFilename ? 2 : 0) | (context.marketTicker ? 4 : 0)
}

function trimInlineTokenTail(token: MarkdownToken) {
  const rawContent = String(token.content ?? '')
  const trimmed = rawContent.replace(/[ \t\r\n]+$/g, '')
  if (trimmed === rawContent)
    return

  token.content = trimmed

  const children = token.children as MarkdownToken[] | undefined
  if (!Array.isArray(children) || children.length === 0)
    return

  while (children.length) {
    const last = children[children.length - 1]
    if (!last) {
      children.pop()
      continue
    }
    if (last.type === 'softbreak' || last.type === 'hardbreak') {
      children.pop()
      continue
    }
    if (last.type === 'text') {
      const lastContent = String(last.content ?? '')
      const next = lastContent.replace(/[ \t\r\n]+$/g, '')
      if (next === lastContent)
        break
      if (next) {
        last.content = next
        break
      }
      children.pop()
      continue
    }
    break
  }
}

function stripLeakedOrderedListMarkerSuffix(token: MarkdownToken) {
  // In streaming mode markdown-it can occasionally leak the next ordered-list
  // marker (e.g. "\n\n2" or "\n\n2.") into the previous list item's paragraph
  // content. Because our renderer uses `whitespace-pre-wrap`, those leaked
  // newlines can create a large blank vertical gap until the next parse tick.
  const rawContent = String(token.content ?? '')
  const leak = rawContent.match(/\r?\n\s*\d+[.)]?\s*$/)
  if (!leak || typeof leak.index !== 'number')
    return

  token.content = rawContent.slice(0, leak.index)

  const children = token.children as MarkdownToken[] | undefined
  if (!Array.isArray(children) || children.length === 0)
    return

  // Sync: drop the text of the leaked marker and the break before it. Only that
  // line: the one above is content, also when it ends with a number.
  const last = children[children.length - 1]
  if (last?.type === 'text' && /^[ \t\r\n\d.)]*$/.test(String(last.content ?? '')))
    children.pop()
  while (/^(?:soft|hard)break$/.test(children[children.length - 1]?.type ?? ''))
    children.pop()
}

function needsListParagraphTokenPatch(token: MarkdownToken, final: boolean) {
  const rawContent = String(token.content ?? '')
  return /[ \t\r\n]+$/.test(rawContent) || (!final && /\r?\n\s*\d+[.)]?\s*$/.test(rawContent))
}

export function parseList(
  tokens: MarkdownToken[],
  index: number,
  options: ParseOptions | undefined,
  parseInlineTokens: ParseInlineTokensFn,
): [ListNode, number] {
  const token = tokens[index]
  const listItems: ListItemNode[] = []
  const linkifyContext = createLinkifyDemotionContextTracker(options, true)
  const parseContext = isParseContext(options) ? options : undefined
  const runtime = parseContext?.runtime
  const includeSourceMap = options?.includeSourceMap === true
  const isFinal = !!options?.final
  const canUseCache = Boolean(
    runtime
    && !isFinal
    && !options?.preTransformTokens
    && !options?.postTransformTokens
    && !options?.customHtmlTags?.length
    && !runtime.tokenizerHasRefDefSyntax
    && isCacheStableLinkValidator(options?.validateLink),
  )
  const inheritedMask = linkifyContextToMask(parseContext?.linkifyDemotionContext)
  let j = index + 1

  while (
    j < tokens.length
    && tokens[j].type !== 'bullet_list_close'
    && tokens[j].type !== 'ordered_list_close'
  ) {
    if (tokens[j].type === 'list_item_open') {
      const openToken = tokens[j]
      const seedMask = inheritedMask | linkifyContextToMask(linkifyContext.snapshot())
      if (canUseCache) {
        const cached = runtime!.listItemNodeCache.get(openToken)
        if (
          cached
          && j + cached.tokenCount <= tokens.length
          && tokens[j + cached.tokenCount - 1] === cached.endToken
          && cached.includeSourceMap === includeSourceMap
          && cached.requireClosingStrong === options?.requireClosingStrong
          && cached.validateLink === options?.validateLink
          && cached.final === isFinal
          && cached.seedLinkifyMask === seedMask
        ) {
          listItems.push(cached.node)
          for (let t = 0; t < cached.triggerRaws.length; t++)
            linkifyContext.remember(cached.triggerRaws[t])
          j += cached.tokenCount
          continue
        }
      }

      const itemChildren: ParsedNode[] = []
      const triggerRaws: string[] = []
      let currentMask = seedMask
      const rememberChildRaw = (raw: string) => {
        linkifyContext.remember(raw)
        if (canUseCache) {
          const nextMask = inheritedMask | linkifyContextToMask(linkifyContext.snapshot())
          if (nextMask !== currentMask) {
            triggerRaws.push(raw)
            currentMask = nextMask
          }
        }
      }
      let k = j + 1
      while (k < tokens.length && tokens[k].type !== 'list_item_close') {
        // Handle different block types inside list items
        if (tokens[k].type === 'paragraph_open') {
          const originalContentToken = tokens[k + 1]
          const contentToken = needsListParagraphTokenPatch(originalContentToken, isFinal)
            ? cloneTokenWithMutableChildren(originalContentToken)
            : originalContentToken
          const preToken = tokens[k - 1]
          if (contentToken !== originalContentToken) {
            if (!isFinal)
              stripLeakedOrderedListMarkerSuffix(contentToken)
            trimInlineTokenTail(contentToken)
          }
          const paragraphRaw = String(contentToken.content ?? '')
          const paragraphNode: ParsedNode = {
            type: 'paragraph',
            children: parseInlineTokens(contentToken.children || [], paragraphRaw, preToken, linkifyContext.options()),
            raw: paragraphRaw,
          }
          if (includeSourceMap)
            applyNodeSourceMap(paragraphNode, tokens[k], options)
          itemChildren.push(paragraphNode)
          rememberChildRaw(paragraphRaw)
          k += 3 // Skip paragraph_open, inline, paragraph_close
        }
        else if (tokens[k].type === 'blockquote_open') {
          // Parse blockquote within list item
          const [blockquoteNode, newIndex] = parseBlockquote(tokens, k, linkifyContext.options(), parseInlineTokens)
          itemChildren.push(blockquoteNode)
          rememberChildRaw(blockquoteNode.raw)
          k = newIndex
        }
        else if (
          tokens[k].type === 'bullet_list_open'
          || tokens[k].type === 'ordered_list_open'
        ) {
          const [nestedListNode, newIndex] = parseList(tokens, k, linkifyContext.options(), parseInlineTokens)
          itemChildren.push(nestedListNode)
          rememberChildRaw(nestedListNode.raw)
          k = newIndex
        }
        else if (tokens[k].type === 'inline') {
          const [htmlNodes, newIndex] = parseNestedHtml(tokens, k, linkifyContext.options(), parseInlineTokens)
          for (const node of htmlNodes) {
            itemChildren.push(node)
            rememberChildRaw(node.raw)
          }
          k = newIndex
        }
        else {
          const handled = parseCommonBlockToken(tokens, k, linkifyContext.options(), containerTokenHandlers, parseInlineTokens)
          if (handled) {
            itemChildren.push(handled[0])
            rememberChildRaw(handled[0].raw)
            k = handled[1]
          }
          else {
            k += 1
          }
        }
      }

      const itemRaw = itemChildren.length === 1
        ? itemChildren[0].raw
        : itemChildren.map(child => child.raw).join('')
      const listItemNode: ListItemNode = {
        type: 'list_item',
        children: itemChildren,
        raw: itemRaw,
      }
      if (includeSourceMap)
        applyNodeSourceMap(listItemNode, openToken, options)
      if (canUseCache && tokens[k]?.type === 'list_item_close') {
        runtime!.listItemNodeCache.set(openToken, {
          endToken: tokens[k],
          tokenCount: (k + 1) - j,
          includeSourceMap,
          requireClosingStrong: options?.requireClosingStrong,
          validateLink: options?.validateLink,
          final: isFinal,
          seedLinkifyMask: seedMask,
          afterLinkifyMask: currentMask,
          triggerRaws,
          node: listItemNode,
        })
      }
      listItems.push(listItemNode)

      j = k + 1 // Move past list_item_close
    }
    else {
      j += 1
    }
  }

  let listRaw = ''
  if (listItems.length > 0) {
    listRaw = listItems[0].raw
    for (let idx = 1; idx < listItems.length; idx++)
      listRaw += `\n${listItems[idx].raw}`
  }

  const listNode: ListNode = {
    type: 'list',
    ordered: token.type === 'ordered_list_open',
    // markdown-it may include attrs like [['start','2']] on ordered_list_open
    start: (() => {
      if (token.attrs && token.attrs.length) {
        const found = token.attrs.find(a => a[0] === 'start')
        if (found) {
          const parsed = Number(found[1])
          return Number.isFinite(parsed) && parsed !== 0 ? parsed : 1
        }
      }
      return undefined
    })(),
    items: listItems,
    raw: listRaw,
  }

  if (includeSourceMap)
    applyNodeSourceMap(listNode, token, options)

  return [listNode, j + 1] // Move past list_close
}
