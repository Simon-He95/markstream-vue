import type { BlockquoteNode, MarkdownToken, ParsedNode, ParseOptions } from '../../types'
import type { ParseInlineTokensFn } from '../inline-parsers/inline-parser-types'
import { createLinkifyDemotionContextTracker } from '../linkifyHeuristics'
import { applyNodeSourceMap } from '../node-source-map'
import { parseCommonBlockToken } from './block-token-parser'
import { containerTokenHandlers } from './container-token-handlers'
import { parseList } from './list-parser'
import { parseNestedHtml } from './nested-html-parser'

export function parseBlockquote(
  tokens: MarkdownToken[],
  index: number,
  options: ParseOptions | undefined,
  parseInlineTokens: ParseInlineTokensFn,
): [BlockquoteNode, number] {
  const blockquoteChildren: ParsedNode[] = []
  const linkifyContext = createLinkifyDemotionContextTracker(options, true)
  let j = index + 1

  // Process blockquote content until closing tag is found
  while (j < tokens.length && tokens[j].type !== 'blockquote_close') {
    const token = tokens[j]
    switch (token.type) {
      case 'paragraph_open': {
        const contentToken = tokens[j + 1]
        const paragraphNode = {
          type: 'paragraph',
          children: parseInlineTokens(contentToken.children || [], String(contentToken.content ?? ''), undefined, linkifyContext.options()),
          raw: String(contentToken.content ?? ''),
        } as ParsedNode
        if (options?.includeSourceMap)
          applyNodeSourceMap(paragraphNode, token, options)
        blockquoteChildren.push(paragraphNode)
        linkifyContext.remember(paragraphNode.raw)
        j += 3 // Skip paragraph_open, inline, paragraph_close
        break
      }
      case 'bullet_list_open':
      case 'ordered_list_open': {
        const [listNode, newIndex] = parseList(tokens, j, linkifyContext.options(), parseInlineTokens)
        blockquoteChildren.push(listNode)
        linkifyContext.remember(listNode.raw)
        j = newIndex
        break
      }
      case 'blockquote_open': {
        const [nestedBlockquote, newIndex] = parseBlockquote(tokens, j, linkifyContext.options(), parseInlineTokens)
        blockquoteChildren.push(nestedBlockquote)
        linkifyContext.remember(nestedBlockquote.raw)
        j = newIndex
        break
      }
      case 'inline': {
        const [htmlNodes, newIndex] = parseNestedHtml(tokens, j, linkifyContext.options(), parseInlineTokens)
        blockquoteChildren.push(...htmlNodes)
        linkifyContext.remember(htmlNodes.map(node => node.raw).join('\n'))
        j = newIndex
        break
      }
      default:{
        const handled = parseCommonBlockToken(tokens, j, linkifyContext.options(), containerTokenHandlers, parseInlineTokens)
        if (handled) {
          blockquoteChildren.push(handled[0])
          linkifyContext.remember(handled[0].raw)
          j = handled[1]
        }
        else {
          j++
        }
        break
      }
    }
  }

  const blockquoteNode: BlockquoteNode = {
    type: 'blockquote',
    children: blockquoteChildren,
    raw: blockquoteChildren.map(child => child.raw).join('\n'),
  }
  if (options?.includeSourceMap)
    applyNodeSourceMap(blockquoteNode, tokens[index], options)

  return [blockquoteNode, j + 1] // Skip blockquote_close
}
