import type { AngularRenderableNode, AngularRenderContext } from './node-helpers'
import { clampPreviewHeight, estimateInfographicPreviewHeight, estimateMermaidPreviewHeight, parsePositiveNumber } from './diagram-height'
import { getHtmlTagFromContent, resolveCodeBlockLanguage, stripCustomHtmlWrapper } from './node-helpers'

export type CodeBlockMode = 'mermaid' | 'd2' | 'infographic' | 'pre' | 'code'

export function resolveNodeOutletCodeMode(
  node: AngularRenderableNode,
  context?: AngularRenderContext,
): CodeBlockMode {
  if (context?.renderCodeBlocksAsPre)
    return 'pre'

  const language = resolveCodeBlockLanguage(node)
  if (language === 'd2' || language === 'd2lang')
    return 'd2'
  if (language === 'infographic')
    return 'infographic'
  if (language === 'mermaid')
    return 'mermaid'
  return 'code'
}

export function resolveHtmlTag(node: AngularRenderableNode) {
  return String((node as any)?.tag || '').trim().toLowerCase() || getHtmlTagFromContent((node as any)?.content)
}

export function coerceCustomHtmlNode(node: AngularRenderableNode) {
  const tag = resolveHtmlTag(node)
  if (!tag)
    return node
  return {
    ...(node as any),
    type: tag,
    tag,
    content: stripCustomHtmlWrapper((node as any)?.content, tag),
  } as AngularRenderableNode
}

export function coerceBuiltinHtmlNode(node: AngularRenderableNode, resolvedType: string) {
  const tag = resolveHtmlTag(node)
  if (!tag)
    return node
  return {
    ...(node as any),
    type: resolvedType,
    tag,
  } as AngularRenderableNode
}

export function resolveNodeOutletCustomInputs(
  node: AngularRenderableNode,
  context?: AngularRenderContext,
) {
  if (String((node as any)?.type || '') !== 'code_block')
    return null

  const codeMode = resolveNodeOutletCodeMode(node, context)
  if (codeMode === 'mermaid') {
    return withEstimatedPreviewHeight(
      context?.mermaidProps,
      estimateMermaidPreviewHeight(getNodeCode(node)),
    )
  }
  if (codeMode === 'd2')
    return context?.d2Props ?? null
  if (codeMode === 'infographic') {
    return withEstimatedPreviewHeight(
      context?.infographicProps,
      estimateInfographicPreviewHeight(getNodeCode(node)),
    )
  }
  return context?.codeBlockProps ?? null
}

function getNodeCode(node: AngularRenderableNode) {
  return String((node as any)?.code ?? '')
}

function withEstimatedPreviewHeight(props: Record<string, any> | null | undefined, estimatedHeight: number) {
  const next = { ...(props || {}) }
  if (parsePositiveNumber(next.estimatedPreviewHeightPx) == null) {
    next.estimatedPreviewHeightPx = clampPreviewHeight(
      estimatedHeight,
      undefined,
      next.maxHeight === 'none' ? null : (parsePositiveNumber(next.maxHeight) ?? undefined),
    )
  }
  return next
}

function getOwnMappingValue(mapping: Record<string, any> | null | undefined, key: string) {
  return mapping && Object.prototype.hasOwnProperty.call(mapping, key)
    ? mapping[key]
    : null
}

export function resolveNodeOutletCustomComponent(
  node: AngularRenderableNode,
  context?: AngularRenderContext,
  customComponents?: Record<string, any> | null,
) {
  const mapping = customComponents ?? context?.customComponents ?? null
  const resolvedType = String((node as any)?.type || '')

  if (resolvedType === 'code_block') {
    const language = resolveCodeBlockLanguage(node)
    const customForLanguage = language ? getOwnMappingValue(mapping, language) : null
    if (customForLanguage)
      return customForLanguage

    const codeMode = resolveNodeOutletCodeMode(node, context)
    if (codeMode === 'mermaid' && getOwnMappingValue(mapping, 'mermaid'))
      return mapping!.mermaid
    if (codeMode === 'd2' && getOwnMappingValue(mapping, 'd2'))
      return mapping!.d2
    if (codeMode === 'infographic' && getOwnMappingValue(mapping, 'infographic'))
      return mapping!.infographic
    if (getOwnMappingValue(mapping, 'code_block'))
      return mapping!.code_block
  }

  const direct = getOwnMappingValue(mapping, resolvedType)
  if (direct)
    return direct

  const tag = resolveHtmlTag(node)
  if (tag && getOwnMappingValue(mapping, tag))
    return mapping![tag]

  return null
}
