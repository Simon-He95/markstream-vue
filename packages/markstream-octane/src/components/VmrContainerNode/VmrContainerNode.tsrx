import type { ParsedNode } from 'stream-markdown-parser'
import type { NodeComponentProps } from '../../types/node-component'
import * as Octane from 'octane'
import { useMemo } from 'octane'
import { sanitizeHtmlAttrs, tokenAttrsToRecord } from 'stream-markdown-parser'
import { normalizeDomAttrs } from '../../utils/htmlToOctane'

export function VmrContainerNode(props: NodeComponentProps<{
  type: 'vmr_container'
  name: string
  attrs?: Record<string, string> | [string, string | null][] | null
  children?: ParsedNode[]
}>) {
  const { node, ctx, renderNode, indexKey } = props
  const containerClass = `vmr-container vmr-container-${node.name}`
  const htmlPolicy = ctx?.htmlPolicy ?? 'safe'
  const boundAttrs = useMemo(() => {
    if (!node.attrs)
      return undefined
    const rawRecord = Array.isArray(node.attrs)
      ? tokenAttrsToRecord(node.attrs)
      : node.attrs
    const sanitized = sanitizeHtmlAttrs(rawRecord, htmlPolicy, 'div')
    return Object.keys(sanitized).length > 0 ? normalizeDomAttrs(sanitized) : undefined
  }, [htmlPolicy, node.attrs])

  return (
    <div className={containerClass} {...(boundAttrs as any)}>
      {(ctx && renderNode && Array.isArray(node.children))
        ? node.children.map((child, idx) => (
            <Octane.Fragment key={`${String(indexKey ?? 'vmr-container')}-${idx}`}>
              {renderNode(child, `${String(indexKey ?? 'vmr-container')}-${idx}`, ctx)}
            </Octane.Fragment>
          ))
        : null}
    </div>
  )
}

export default VmrContainerNode
