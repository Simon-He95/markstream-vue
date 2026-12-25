import type { ParsedNode } from 'stream-markdown-parser'
import type { NodeComponentProps } from '../../types/node-component'
import * as Octane from 'octane'
import { isUnsafeHtmlUrl } from 'stream-markdown-parser'
import { NodeRenderer } from '../NodeRenderer.tsrx'

export function BlockquoteNode(props: NodeComponentProps<{ type: 'blockquote', children?: ParsedNode[] }>) {
  const { node, ctx, renderNode, indexKey, children } = props
  const rawCite = (node as any)?.cite
  const safeCite = typeof rawCite === 'string' && rawCite.trim() && !isUnsafeHtmlUrl(rawCite, { tagName: 'blockquote', attrName: 'cite' })
    ? rawCite
    : undefined
  return (
    <blockquote className="blockquote-node" dir="auto" cite={safeCite}>
      {children ?? (ctx && renderNode
        ? (
            <NodeRenderer
              nodes={node.children || []}
              indexKey={`blockquote-${String(indexKey ?? 'blockquote')}`}
              customId={ctx.customId}
              isDark={ctx.isDark}
              typewriter={ctx.typewriter}
              viewportPriority
              codeBlockStream={ctx.codeBlockStream}
              renderCodeBlocksAsPre={ctx.renderCodeBlocksAsPre}
              codeBlockOptions={ctx.codeBlockOptions}
              codeBlockProps={ctx.codeBlockProps}
              themes={ctx.codeBlockThemes?.themes}
              codeBlockDarkTheme={ctx.codeBlockThemes?.darkTheme}
              codeBlockLightTheme={ctx.codeBlockThemes?.lightTheme}
              codeBlockMinWidth={ctx.codeBlockThemes?.minWidth}
              codeBlockMaxWidth={ctx.codeBlockThemes?.maxWidth}
              htmlPolicy={ctx.htmlPolicy}
              showTooltips={ctx.showTooltips}
              onCopy={ctx.events.onCopy}
              onHandleArtifactClick={ctx.events.onHandleArtifactClick}
            />
          )
        : null)}
    </blockquote>
  )
}

export default BlockquoteNode
