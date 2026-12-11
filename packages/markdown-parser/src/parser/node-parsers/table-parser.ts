import type {
  MarkdownToken,
  ParseOptions,
  TableCellNode,
  TableNode,
  TableRowNode,
} from '../../types'
import type { ParseInlineTokensFn } from '../inline-parsers/inline-parser-types'
import type { LinkifyDemotionContext } from '../linkifyHeuristics'
import type { ParseContext } from '../parse-context'
import { isCacheStableLinkValidator } from '../../plugins/linkTokenMetadata'
import { inferLinkifyDemotionContext } from '../linkifyHeuristics'
import { ensureParseContext, isParseContext } from '../parse-context'

const TABLE_ROW_CACHE_LIMIT = 32

function tableLinkifyContextToMask(context?: LinkifyDemotionContext): number {
  if (!context)
    return 0
  return (context.filename ? 1 : 0) | (context.explicitFilename ? 2 : 0) | (context.marketTicker ? 4 : 0)
}

function buildTableRowSignature(tokens: MarkdownToken[], trOpenIdx: number, trCloseIdx: number): string {
  let sig = ''
  let k = trOpenIdx + 1
  while (k < trCloseIdx) {
    if (tokens[k].type === 'th_open' || tokens[k].type === 'td_open') {
      const align = extractAlign(tokens[k].attrs) ?? 'left'
      const contentToken = tokens[k + 1]
      const content = String(contentToken?.content ?? '')
      sig += `${align}\u0001${content}`
      const children = contentToken?.children as MarkdownToken[] | undefined
      if (Array.isArray(children) && children.length > 0) {
        if (children.length === 1 && children[0]?.type === 'text' && children[0].content === content) {
          sig += '\u0002T'
        }
        else {
          for (let c = 0; c < children.length; c++) {
            const child = children[c]
            sig += `\u0002${child.type}:${child.markup ?? ''}:${child.content ?? ''}`
            if (child.attrs && child.attrs.length > 0) {
              for (let a = 0; a < child.attrs.length; a++)
                sig += `|${child.attrs[a][0]}=${child.attrs[a][1]}`
            }
          }
        }
      }
      sig += '\u0003'
      k += 3
    }
    else {
      k++
    }
  }
  return sig
}

// Extract alignment from attrs (e.g. ['style','text-align:left'])
function extractAlign(attrs: MarkdownToken['attrs']): 'left' | 'right' | 'center' | undefined {
  if (!attrs)
    return 'left'
  for (const a of attrs) {
    if (!a)
      continue
    const [key, val] = a
    if (!val)
      continue
    const value = String(val).trim().toLowerCase()
    if (key === 'style') {
      const m = /text-align\s*:\s*(left|right|center)/i.exec(value)
      if (m)
        return m[1].toLowerCase() as TableCellNode['align']
    }
  }
  return 'left'
}

function hasTableCellContext(context?: LinkifyDemotionContext) {
  return context?.filename === true || context?.explicitFilename === true || context?.marketTicker === true
}

function mergeTableCellContext(
  left?: LinkifyDemotionContext,
  right?: LinkifyDemotionContext,
) {
  const merged = {
    filename: left?.filename || right?.filename,
    explicitFilename: left?.explicitFilename || right?.explicitFilename,
    marketTicker: left?.marketTicker || right?.marketTicker,
  }
  return hasTableCellContext(merged) ? merged : undefined
}

function parseOptionsForTableCell(
  options: ParseOptions | undefined,
  headerRaw?: string,
  rowContext?: LinkifyDemotionContext,
) {
  const cellContext = mergeTableCellContext(inferLinkifyDemotionContext(headerRaw), rowContext)
  if (!hasTableCellContext(cellContext))
    return options

  const parseContext = ensureParseContext(options)
  const inheritedContext = parseContext.linkifyDemotionContext
  return {
    ...parseContext,
    linkifyDemotionContext: {
      filename: inheritedContext?.filename || cellContext?.filename,
      explicitFilename: inheritedContext?.explicitFilename || cellContext?.explicitFilename,
      marketTicker: inheritedContext?.marketTicker || cellContext?.marketTicker,
    },
  } as ParseContext
}

export function parseTable(
  tokens: MarkdownToken[],
  index: number,
  options: ParseOptions | undefined,
  parseInlineTokens: ParseInlineTokensFn,
): [TableNode, number] {
  const parseContext = isParseContext(options) ? options : undefined
  const runtime = parseContext?.runtime
  const tableStartLine = Array.isArray(tokens[index]?.map) ? Number(tokens[index].map[0]) : -1
  const isFinal = !!options?.final
  const customHtmlTagsKey = (options?.customHtmlTags ?? []).join('\0')
  const linkifyMask = tableLinkifyContextToMask(parseContext?.linkifyDemotionContext)
  const canUseRowCache = Boolean(
    runtime
    && tableStartLine >= 0
    && !isFinal
    && !options?.preTransformTokens
    && !options?.postTransformTokens
    && !runtime.tokenizerHasRefDefSyntax
    && isCacheStableLinkValidator(options?.validateLink),
  )
  const prevCachedTable = canUseRowCache ? runtime!.tableRowCache.get(tableStartLine) : undefined
  let headerKey = ''
  let prevRowsMatching = false
  const nextCachedRows: Array<{ rowKey: string, node: TableRowNode }> | undefined = canUseRowCache ? [] : undefined

  let j = index + 1
  let headerRow: TableRowNode | null = null
  const rows: TableRowNode[] = []
  let isHeader = false
  while (j < tokens.length && tokens[j].type !== 'table_close') {
    if (tokens[j].type === 'thead_open') {
      isHeader = true
      j++
    }
    else if (tokens[j].type === 'thead_close') {
      isHeader = false
      j++
    }
    else if (
      tokens[j].type === 'tbody_open'
      || tokens[j].type === 'tbody_close'
    ) {
      j++
    }
    else if (tokens[j].type === 'tr_open') {
      let trCloseIdx = j + 1
      if (canUseRowCache && !isHeader) {
        while (trCloseIdx < tokens.length && tokens[trCloseIdx].type !== 'tr_close')
          trCloseIdx++
        const isInteriorBodyRow = trCloseIdx < tokens.length && tokens[trCloseIdx + 1]?.type === 'tr_open'
        if (isInteriorBodyRow) {
          const rowIndex = rows.length
          const rowKey = buildTableRowSignature(tokens, j, trCloseIdx)
          if (prevRowsMatching && prevCachedTable && prevCachedTable.rows[rowIndex]?.rowKey === rowKey) {
            const cachedNode = prevCachedTable.rows[rowIndex].node
            rows.push(cachedNode)
            nextCachedRows!.push({ rowKey, node: cachedNode })
            j = trCloseIdx + 1
            continue
          }
          // Parse row normally and store into nextCachedRows below
          const cells: TableCellNode[] = []
          let k = j + 1
          let rowContext: LinkifyDemotionContext | undefined
          while (k < trCloseIdx) {
            if (tokens[k].type === 'th_open' || tokens[k].type === 'td_open') {
              const isHeaderCell = tokens[k].type === 'th_open'
              const contentToken = tokens[k + 1]
              const content = String(contentToken.content ?? '')
              const align = extractAlign(tokens[k].attrs)
              const cellIndex = cells.length
              const isBodyCell = !isHeaderCell && !isHeader
              const headerRaw = isBodyCell ? headerRow?.cells[cellIndex]?.raw : undefined

              cells.push({
                type: 'table_cell',
                header: isHeaderCell || isHeader,
                children: parseInlineTokens(contentToken.children || [], content, undefined, parseOptionsForTableCell(options, headerRaw, isBodyCell ? rowContext : undefined)),
                raw: content,
                align,
              })

              if (isBodyCell)
                rowContext = mergeTableCellContext(rowContext, inferLinkifyDemotionContext(content))

              k += 3
            }
            else {
              k++
            }
          }
          const rowNode: TableRowNode = {
            type: 'table_row',
            cells,
            raw: cells.map(cell => cell.raw).join('|'),
          }
          rows.push(rowNode)
          nextCachedRows!.push({ rowKey, node: rowNode })
          j = trCloseIdx + 1
          continue
        }
      }

      const cells: TableCellNode[] = []
      let k = j + 1
      let rowContext: LinkifyDemotionContext | undefined

      while (k < tokens.length && tokens[k].type !== 'tr_close') {
        if (tokens[k].type === 'th_open' || tokens[k].type === 'td_open') {
          const isHeaderCell = tokens[k].type === 'th_open'
          const contentToken = tokens[k + 1]
          const content = String(contentToken.content ?? '')
          const align = extractAlign(tokens[k].attrs)
          const cellIndex = cells.length
          const isBodyCell = !isHeaderCell && !isHeader
          const headerRaw = isBodyCell ? headerRow?.cells[cellIndex]?.raw : undefined

          cells.push({
            type: 'table_cell',
            header: isHeaderCell || isHeader,
            children: parseInlineTokens(contentToken.children || [], content, undefined, parseOptionsForTableCell(options, headerRaw, isBodyCell ? rowContext : undefined)),
            raw: content,
            align,
          })

          if (isBodyCell)
            rowContext = mergeTableCellContext(rowContext, inferLinkifyDemotionContext(content))

          k += 3 // Skip th_open/td_open, inline, th_close/td_close
        }
        else {
          k++
        }
      }

      const rowNode: TableRowNode = {
        type: 'table_row',
        cells,
        raw: cells.map(cell => cell.raw).join('|'),
      }

      if (isHeader) {
        headerRow = rowNode
        if (canUseRowCache) {
          headerKey = cells.map(cell => `${cell.align ?? 'left'}\u0001${cell.raw}`).join('\u0002')
          prevRowsMatching = Boolean(
            prevCachedTable
            && prevCachedTable.headerKey === headerKey
            && prevCachedTable.final === isFinal
            && prevCachedTable.requireClosingStrong === options?.requireClosingStrong
            && prevCachedTable.validateLink === options?.validateLink
            && prevCachedTable.customHtmlTagsKey === customHtmlTagsKey
            && prevCachedTable.linkifyMask === linkifyMask,
          )
        }
      }
      else {
        rows.push(rowNode)
      }

      j = k + 1 // Skip tr_close
    }
    else {
      j++
    }
  }

  if (canUseRowCache && nextCachedRows && nextCachedRows.length > 0) {
    const cache = runtime!.tableRowCache
    if (cache.has(tableStartLine)) {
      cache.delete(tableStartLine)
    }
    else if (cache.size >= TABLE_ROW_CACHE_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined)
        cache.delete(oldest)
    }
    cache.set(tableStartLine, {
      headerKey,
      final: isFinal,
      requireClosingStrong: options?.requireClosingStrong,
      validateLink: options?.validateLink,
      customHtmlTagsKey,
      linkifyMask,
      rows: nextCachedRows,
    })
  }

  if (!headerRow) {
    // Default empty header if none found
    headerRow = {
      type: 'table_row',
      cells: [],
      raw: '',
    }
  }

  const tokenLoading = tokens[index].loading === true

  const tableNode: TableNode = {
    type: 'table',
    header: headerRow,
    rows,
    loading: tokenLoading && !options?.final && rows.length === 0,
    raw: [headerRow, ...rows].map(row => row.raw).join('\n'),
  }

  return [tableNode, j + 1] // Skip table_close
}
