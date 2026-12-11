import type { Ref } from 'vue'

const SCROLL_PARENT_OVERFLOW_RE = /auto|scroll|overlay/i

export interface ViewportRootOptions {
  isClient: boolean
  scrollRoot?: () => HTMLElement | null
}

export interface ViewportRootController {
  resolveViewportRoot: (node?: HTMLElement | null) => HTMLElement | null
  resolveScrollContainer: (node?: HTMLElement | null) => HTMLElement | null
  isReverseFlexScrollRoot: (root: HTMLElement) => boolean
  getNormalizedScrollTop: (
    root: HTMLElement,
    doc: Document,
    isViewportRoot: boolean,
  ) => number
  getOffsetTopWithinRoot: (node: HTMLElement, root: HTMLElement) => number
}

function hasOverflowScrollStyle(style: CSSStyleDeclaration | null | undefined) {
  if (!style)
    return false

  const overflowY = (style.overflowY || '').toLowerCase()
  const overflow = (style.overflow || '').toLowerCase()

  return SCROLL_PARENT_OVERFLOW_RE.test(overflowY)
    || SCROLL_PARENT_OVERFLOW_RE.test(overflow)
}

function isActuallyScrollableElement(element: HTMLElement) {
  const verticalOverflow = Math.ceil(element.scrollHeight) > Math.ceil(element.clientHeight) + 1
  const horizontalOverflow = Math.ceil(element.scrollWidth) > Math.ceil(element.clientWidth) + 1

  return verticalOverflow || horizontalOverflow
}

export function useViewportRoot(
  containerRef: Ref<HTMLElement | undefined>,
  options: ViewportRootOptions,
): ViewportRootController {
  // Microtask-scoped memoization of ancestor viewport-root walks: when dozens of
  // sibling nodes register in the same post-flush/rAF batch, shared ancestors are
  // computed at most once instead of repeating getComputedStyle + scrollHeight
  // per element. Cleared at the end of the microtask so it never goes stale.
  let tickRootCache: Map<HTMLElement, HTMLElement | null> | null = null
  let tickClearScheduled = false

  function getTickRootCache() {
    if (!tickRootCache)
      tickRootCache = new Map()
    if (!tickClearScheduled) {
      tickClearScheduled = true
      queueMicrotask(() => {
        tickRootCache?.clear()
        tickClearScheduled = false
      })
    }
    return tickRootCache
  }

  // Per-root cache for `isReverseFlexScrollRoot` validated against className and
  // inline cssText so scroll events avoid calling `getComputedStyle(root)` on
  // every tick while reflecting any class/style mutation immediately.
  const reverseFlexCache = new WeakMap<HTMLElement, { className: string, cssText: string, result: boolean }>()

  function resolveExplicitScrollRoot() {
    return options.scrollRoot?.() ?? null
  }

  function resolveViewportRoot(node?: HTMLElement | null) {
    if (typeof window === 'undefined')
      return null

    const explicitRoot = resolveExplicitScrollRoot()
    if (explicitRoot)
      return explicitRoot

    const base = node ?? containerRef.value

    if (!base)
      return null

    const cache = getTickRootCache()
    if (cache.has(base))
      return cache.get(base) ?? null

    const doc = base.ownerDocument || document
    const rootScrollable = doc.scrollingElement || doc.documentElement

    const visited: HTMLElement[] = []
    let current: HTMLElement | null = base
    let found: HTMLElement | null = null

    while (current) {
      if (cache.has(current)) {
        found = cache.get(current) ?? null
        break
      }

      if (current === doc.body || current === rootScrollable)
        break

      const style = window.getComputedStyle(current)

      if (hasOverflowScrollStyle(style) && isActuallyScrollableElement(current)) {
        found = current
        cache.set(current, current)
        break
      }

      visited.push(current)
      current = current.parentElement
    }

    for (let i = 0; i < visited.length; i++)
      cache.set(visited[i]!, found)

    return found
  }

  function resolveScrollContainer(node?: HTMLElement | null) {
    const explicitRoot = resolveExplicitScrollRoot()
    if (explicitRoot)
      return explicitRoot

    const resolved = resolveViewportRoot(node ?? containerRef.value ?? null)

    if (resolved)
      return resolved

    const host = node?.ownerDocument
      ?? containerRef.value?.ownerDocument
      ?? (typeof document !== 'undefined' ? document : null)

    return (host?.scrollingElement as HTMLElement | null)
      || host?.documentElement
      || null
  }

  function isReverseFlexScrollRoot(root: HTMLElement) {
    if (!options.isClient)
      return false

    const className = root.className
    const cssText = root.style?.cssText ?? ''
    const cached = reverseFlexCache.get(root)
    if (cached && cached.className === className && cached.cssText === cssText)
      return cached.result

    try {
      const style = window.getComputedStyle(root)
      const display = (style.display || '').toLowerCase()
      const result = display.includes('flex')
        && (style.flexDirection || '').toLowerCase().endsWith('reverse')

      reverseFlexCache.set(root, { className, cssText, result })
      return result
    }
    catch {
      return false
    }
  }

  function getNormalizedScrollTop(
    root: HTMLElement,
    doc: Document,
    isViewportRoot: boolean,
  ) {
    if (isViewportRoot)
      return getDocumentScrollTop(doc)

    const raw = root.scrollTop

    if (!isReverseFlexScrollRoot(root))
      return raw

    const distanceFromBottom = raw < 0 ? -raw : raw
    const max = Math.max(
      0,
      (root.scrollHeight ?? 0) - (root.clientHeight ?? 0),
    )

    return max - distanceFromBottom
  }

  function isDocumentScrollRoot(root: HTMLElement, doc: Document) {
    return root === doc.documentElement
      || root === doc.body
      || root === doc.scrollingElement
  }

  function getDocumentScrollTop(doc: Document) {
    const scrollingTop = Number((doc.scrollingElement as HTMLElement | null)?.scrollTop)
    const documentTop = Number(doc.documentElement?.scrollTop ?? 0)
    const bodyTop = Number(doc.body?.scrollTop ?? 0)

    return Math.max(
      0,
      Number.isFinite(scrollingTop) ? scrollingTop : 0,
      Number.isFinite(documentTop) ? documentTop : 0,
      Number.isFinite(bodyTop) ? bodyTop : 0,
    )
  }

  function getOffsetTopWithinRoot(node: HTMLElement, root: HTMLElement) {
    const doc = root.ownerDocument || node.ownerDocument || document

    if (isDocumentScrollRoot(root, doc))
      return node.getBoundingClientRect().top + getDocumentScrollTop(doc)

    const rootRect = root.getBoundingClientRect()
    const nodeRect = node.getBoundingClientRect()
    const normalizedScrollTop = getNormalizedScrollTop(root, doc, false)

    return nodeRect.top - rootRect.top + normalizedScrollTop
  }

  return {
    resolveViewportRoot,
    resolveScrollContainer,
    isReverseFlexScrollRoot,
    getNormalizedScrollTop,
    getOffsetTopWithinRoot,
  }
}
