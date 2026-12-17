import type { MarkdownNodeSourceMap, MarkdownToken, ParsedNode, ParseOptions } from '../types'
import { isParseContext } from './parse-context'

function mapSourceLineRange(
  startLine: number,
  endLine: number,
  options?: ParseOptions,
): MarkdownNodeSourceMap {
  const mapper = isParseContext(options) ? options.sourceLineMapper : undefined
  if (!mapper) {
    return {
      startLine,
      endLine,
    }
  }

  const mappedStartRange = mapper(startLine)
  const mappedEndLine = endLine > startLine
    ? mapper(endLine - 1).endLine
    : mapper(endLine).startLine

  return {
    startLine: mappedStartRange.startLine,
    endLine: Math.max(mappedStartRange.startLine, mappedEndLine),
  }
}

function lineAtOffset(source: string, target: number, offsets?: number[]) {
  if (offsets) {
    let low = 0
    let high = offsets.length
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2)
      if (offsets[mid] <= target)
        low = mid
      else
        high = mid
    }
    return low
  }
  let line = 0
  for (let i = 0; i < target; i++) {
    if (source[i] === '\n' || (source[i] === '\r' && source[i + 1] !== '\n'))
      line++
  }
  return line
}

function sourceLineRangeFromOffsets(source: string, start: number, end: number, offsets?: number[]): MarkdownNodeSourceMap {
  const startIndex = Math.max(0, Math.min(source.length, Math.trunc(start)))
  const endIndex = Math.max(startIndex, Math.min(source.length, Math.trunc(end)))
  const startLine = lineAtOffset(source, startIndex, offsets)
  let endLine = lineAtOffset(source, endIndex, offsets)

  if (endIndex > startIndex && source[endIndex - 1] !== '\n' && source[endIndex - 1] !== '\r')
    endLine++

  return {
    startLine,
    endLine,
  }
}

export function createSourceMapFromOffsets(
  source: string,
  start: number,
  end: number,
  options?: ParseOptions,
): MarkdownNodeSourceMap {
  const offsets = isParseContext(options) && options.sourceMarkdown === source ? options.sourceLineOffsets : undefined
  const range = sourceLineRangeFromOffsets(source, start, end, offsets)
  return mapSourceLineRange(range.startLine, range.endLine, options)
}

function readSourceMap(token: MarkdownToken | undefined, options?: ParseOptions): MarkdownNodeSourceMap | null {
  const map = token?.map
  if (!Array.isArray(map) || map.length < 2)
    return null

  const startLine = Number(map[0])
  const endLine = Number(map[1])
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine))
    return null

  return mapSourceLineRange(startLine, endLine, options)
}

export function applyNodeSourceMap<TNode extends ParsedNode>(
  node: TNode,
  token: MarkdownToken | undefined,
  options?: ParseOptions,
): TNode {
  if (!options?.includeSourceMap)
    return node

  const sourceMap = readSourceMap(token, options)
  if (!sourceMap)
    return node

  node.sourceMap = sourceMap
  if (node.type === 'code_block') {
    const codeNode = node as Extract<ParsedNode, { type: 'code_block' }>
    codeNode.startLine = sourceMap.startLine
    codeNode.endLine = sourceMap.endLine
  }

  return node
}

export function applyNodeSourceMapRange<TNode extends ParsedNode>(
  node: TNode,
  token: MarkdownToken | undefined,
  endLine: number,
  options?: ParseOptions,
): TNode {
  if (!options?.includeSourceMap)
    return node

  const map = token?.map
  if (!Array.isArray(map) || map.length < 2)
    return node

  const startLine = Number(map[0])
  const tokenEndLine = Number(map[1])
  const rangeEndLine = Number(endLine)
  if (!Number.isFinite(startLine) || !Number.isFinite(tokenEndLine) || !Number.isFinite(rangeEndLine))
    return node

  const sourceMap = mapSourceLineRange(startLine, Math.max(tokenEndLine, rangeEndLine), options)

  node.sourceMap = sourceMap
  return node
}
