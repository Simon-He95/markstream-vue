import type { ParsedNode } from 'stream-markdown-parser'
import type { NodeComponentProps } from '../../types/node-component'
import type { OctaneHeadingAttributes } from '../../types/octane'
import clsx from 'clsx'
import * as Octane from 'octane'
import { sanitizeHtmlAttrs, tokenAttrsToRecord } from 'stream-markdown-parser'
import { renderNodeChildren } from '../../renderers/renderChildren.tsrx'
import { normalizeDomAttrs } from '../../utils/htmlToOctane'

export function HeadingNode(props: NodeComponentProps<{ type: 'heading', level?: number, children?: ParsedNode[], attrs?: Record<string, string | boolean> }>) {
  const { node, ctx, renderNode, indexKey, children } = props
  const level = Math.min(6, Math.max(1, Math.trunc(Number(node.level) || 1)))
  type HeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  const Tag = (`h${level}`) as HeadingTag
  const rawAttrs = (node as any)?.attrs
  const recordAttrs = Array.isArray(rawAttrs)
    ? tokenAttrsToRecord(rawAttrs)
    : (rawAttrs && typeof rawAttrs === 'object'
        ? Object.fromEntries(
            Object.entries(rawAttrs as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
              .map(([k, v]) => [k, v === true ? '' : String(v)]),
          )
        : {})
  const normalized = normalizeDomAttrs(sanitizeHtmlAttrs(recordAttrs, ctx?.htmlPolicy ?? 'safe', Tag))
  const { className: classNameAttr, style: styleAttr, ...restAttrs } = normalized

  return (
    <Tag
      dir="auto"
      className={clsx('heading-node font-semibold', `heading-${level}`, classNameAttr as any)}
      {...(typeof styleAttr === 'object' && styleAttr != null ? { style: styleAttr as any } : {})}
      {...(restAttrs as OctaneHeadingAttributes)}
    >
      {children ?? (ctx && renderNode
        ? renderNodeChildren(node.children, ctx, String(indexKey ?? `heading-${level}`), renderNode)
        : null)}
    </Tag>
  )
}

export default HeadingNode
