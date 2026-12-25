export * from './code-block-editing'
export * from './code-block-header'
export { buildStreamDiffsSurfaceCSS } from './code-block-surface'
export { disposeOwnedD2Instance } from './d2-worker'
export type { D2WorkerOwner } from './d2-worker'
export * from './diff-preview'
export { applyMermaidThemeDirective } from './mermaid-source'
export { createPanGesture } from './pan-gesture'
export type { PanGesture, PanGestureOptions, PanPoint } from './pan-gesture'
export { measurePreCodeDiffLines } from './pre-code-diff-metrics'
export type { DiffLineMetric } from './pre-code-diff-metrics'

export * from './pre-code-theme'
export * from './pre-code-theme-name'
export * from './pre-code-visual'
export { createRendererStreamBridge, RENDERER_STREAM_DEFAULTS } from './renderer-stream-bridge'
export { resolveStreamingTextState, resolveStreamingTextUpdate } from './resolve-streaming-text-state'
export * from './shiki-language'
export { getPlainTextContent, isSimpleInlineNode, resolveSimpleInlineChildren } from './simple-inline'
export type { SimpleInlineNode, SimpleInlineTextNode } from './simple-inline'
export { createSmoothMarkdownStream } from './smooth-stream-controller'
export { createStreamingTextDom, createStreamingTextScope } from './streaming-text-dom'
export type { StreamingTextScope } from './streaming-text-dom'
export { createStreamingTextFade } from './streaming-text-fade'

export type { FadeSegment } from './streaming-text-fade'
export { extractRenderedSvg, sanitizeSvgElement, toSafeSvgMarkup } from './svg-markup'
export type {
  ResolveStreamingTextStateOptions,
  ResolveStreamingTextUpdateOptions,
  SmoothMarkdownStreamController,
  SmoothMarkdownStreamOptions,
  SmoothMarkdownStreamSnapshot,
  SmoothStreamNotify,
  StreamingRenderState,
  StreamingTextStateResult,
} from './types'
