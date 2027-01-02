import type {
  DefinitionItemNode,
  DefinitionListNode,
  MarkdownToken,
  ParsedNode,
  ParseOptions,
} from '../../types'
import type { ParseInlineTokensFn } from '../inline-parsers/inline-parser-types'
import { createLinkifyDemotionContextTracker } from '../linkifyHeuristics'
import { applyNodeSourceMap } from '../node-source-map'
import { parseCommonBlockToken } from './block-token-parser'
import { parseBlockquote } from './blockquote-parser'
import { containerTokenHandlers } from './container-token-handlers'
import { parseList } from './list-parser'

function joinRaw(nodes: ParsedNode[], separator = '') {
  return nodes.map(node => node.raw).join(separator)
}

export function parseDefinitionList(
  tokens: MarkdownToken[],
  index: number,
  options: ParseOptions | undefined,
  parseInlineTokens: ParseInlineTokensFn,
): [DefinitionListNode, number] {
  const items: DefinitionItemNode[] = []
  const linkifyContext = createLinkifyDemotionContextTracker(options, true)
  let j = index + 1

  const add = (node: ParsedNode) => {
    items[items.length - 1]?.definition.push(node)
    linkifyContext.remember(node.raw)
  }

  while (j < tokens.length && tokens[j].type !== 'dl_close') {
    const token = tokens[j]
    switch (token.type) {
      case 'dt_open': {
        const term = parseInlineTokens(tokens[j + 1]?.children || [], undefined, undefined, linkifyContext.options())
        linkifyContext.remember(joinRaw(term))
        items.push({ type: 'definition_item', term, definition: [], raw: '' })
        j += 3 // Skip dt_open, inline, dt_close
        break
      }
      case 'paragraph_open': {
        const content = String(tokens[j + 1]?.content ?? '')
        const paragraph: ParsedNode = {
          type: 'paragraph',
          children: parseInlineTokens(tokens[j + 1]?.children || [], content, undefined, linkifyContext.options()),
          raw: content,
        }
        if (options?.includeSourceMap)
          applyNodeSourceMap(paragraph, token, options)
        add(paragraph)
        j += 3 // Skip paragraph_open, inline, paragraph_close
        break
      }
      case 'bullet_list_open':
      case 'ordered_list_open': {
        const [list, next] = parseList(tokens, j, linkifyContext.options(), parseInlineTokens)
        add(list)
        j = next
        break
      }
      case 'blockquote_open': {
        const [blockquote, next] = parseBlockquote(tokens, j, linkifyContext.options(), parseInlineTokens)
        add(blockquote)
        j = next
        break
      }
      default: {
        // dd_open and dd_close end up here too: a term's definitions follow each other in its item.
        const handled = parseCommonBlockToken(tokens, j, linkifyContext.options(), containerTokenHandlers, parseInlineTokens)
        if (handled)
          add(handled[0])
        j = handled ? handled[1] : j + 1
      }
    }
  }

  for (const entry of items)
    entry.raw = `${joinRaw(entry.term)}: ${joinRaw(entry.definition, '\n')}`

  const definitionListNode: DefinitionListNode = {
    type: 'definition_list',
    items,
    raw: items.map(item => item.raw).join('\n'),
  }

  return [definitionListNode, j + 1] // Skip dl_close
}
