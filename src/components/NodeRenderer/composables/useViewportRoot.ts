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

function isTestRuntime() {
  if (typeof globalThis === 'undefined' || !('process' in globalThis))
    return false
  const globalProcess = Reflect.get(globalThis, 'process') as { env?: { NODE_ENV?: string, VITEST?: string } } | undefined
  return globalProcess?.env?.NODE_ENV === 'test' || Boolean(globalProcess?.env?.VITEST)
}

interface AncestorStyleEntry {
  el: HTMLElement
  parent: HTMLElement | null
  className: string
  cssText: string
}

export function useViewportRoot(
  containerRef: Ref<HTMLElement | undefined>,
  options: ViewportRootOptions,
): ViewportRootController {
  // Microtask-scoped memoization of ancestor viewport-root walks for arbitrary
  // non-container targets.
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

  // Per-element cache for `hasOverflowScrollStyle` validated against className
  // and inline cssText so repeated viewport-root lookups skip getComputedStyle.
  const overflowStyleCache = new WeakMap<HTMLElement, { className: string, cssText: string, result: boolean }>()

  function hasOverflowScrollStyleCached(element: HTMLElement) {
    const className = element.className
    const cssText = element.style?.cssText ?? ''
    const cached = overflowStyleCache.get(element)
    if (cached && cached.className === className && cached.cssText === cssText)
      return cached.result

    const result = hasOverflowScrollStyle(window.getComputedStyle(element))
    overflowStyleCache.set(element, { className, cssText, result })
    return result
  }

  // Per-frame memoization for `isActuallyScrollableElement(candidate)` so
  // scrollHeight/clientHeight are read at most once per frame per candidate
  // without ever permanently caching `null` before content overflows.
  const frameScrollableCache = new Map<HTMLElement, boolean>()
  let frameScrollableClearScheduled = false

  function isActuallyScrollableCached(element: HTMLElement) {
    const cached = frameScrollableCache.get(element)
    if (cached !== undefined)
      return cached

    const result = isActuallyScrollableElement(element)
    frameScrollableCache.set(element, result)
    if (!frameScrollableClearScheduled) {
      frameScrollableClearScheduled = true
      const clear = () => {
        frameScrollableCache.clear()
        frameScrollableClearScheduled = false
      }
      if (!isTestRuntime() && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
        window.requestAnimationFrame(clear)
      else
        queueMicrotask(clear)
    }
    return result
  }

  // Cached overflow-scroll candidate ancestors for `containerRef.value`,
  // validated against ancestor parent links, className, and inline cssText.
  let cachedContainerEl: HTMLElement | null = null
  let cachedAncestorChain: AncestorStyleEntry[] = []
  let cachedScrollCandidates: HTMLElement[] = []

  function isContainerAncestorCacheValid(container: HTMLElement) {
    if (cachedContainerEl !== container || !cachedAncestorChain.length)
      return false
    for (let i = 0; i < cachedAncestorChain.length; i++) {
      const entry = cachedAncestorChain[i]!
      if (
        entry.el.parentElement !== entry.parent
        || entry.el.className !== entry.className
        || (entry.el.style?.cssText ?? '') !== entry.cssText
      ) {
        return false
      }
    }
    return true
  }

  function getContainerScrollCandidates(container: HTMLElement) {
    if (isContainerAncestorCacheValid(container))
      return cachedScrollCandidates

    const doc = container.ownerDocument || document
    const rootScrollable = doc.scrollingElement || doc.documentElement
    const chain: AncestorStyleEntry[] = []
    const candidates: HTMLElement[] = []
    let current: HTMLElement | null = container

    while (current && current !== doc.body && current !== rootScrollable) {
      const parent = current.parentElement
      const className = current.className
      const cssText = current.style?.cssText ?? ''
      chain.push({ el: current, parent, className, cssText })
      if (hasOverflowScrollStyleCached(current))
        candidates.push(current)
      current = parent
    }

    cachedContainerEl = container
    cachedAncestorChain = chain
    cachedScrollCandidates = candidates
    return candidates
  }

  function resolveContainerViewportRoot(container: HTMLElement) {
    const candidates = getContainerScrollCandidates(container)
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!
      if (isActuallyScrollableCached(candidate))
        return candidate
    }
    return null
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

    const container = containerRef.value
    const base = node ?? container

    if (!base)
      return null

    if (container) {
      if (base === container)
        return resolveContainerViewportRoot(container)
      // Fast path for `.node-slot` (1 level) and `.node-content` (2 levels)
      // inside `containerRef.value`: delegate directly to container's cached
      // ancestor candidates once local non-scrollable wrapper styles are verified.
      const parent = base.parentElement
      if (parent === container) {
        if (hasOverflowScrollStyleCached(base) && isActuallyScrollableCached(base))
          return base
        return resolveContainerViewportRoot(container)
      }
      if (parent && parent.parentElement === container) {
        if (hasOverflowScrollStyleCached(base) && isActuallyScrollableCached(base))
          return base
        if (hasOverflowScrollStyleCached(parent) && isActuallyScrollableCached(parent))
          return parent
        return resolveContainerViewportRoot(container)
      }
    }

    const cache = getTickRootCache()
    if (cache.has(base))
      return cache.get(base) ?? null

    const doc = base.ownerDocument || document
    const rootScrollable = doc.scrollingElement || doc.documentElement

    const visited: HTMLElement[] = []
    let current: HTMLElement | null = base
    let found: HTMLElement | null = null

    while (current) {
      if (container && current === container) {
        found = resolveContainerViewportRoot(container)
        break
      }

      if (cache.has(current)) {
        found = cache.get(current) ?? null
        break
      }

      if (current === doc.body || current === rootScrollable)
        break

      if (hasOverflowScrollStyleCached(current) && isActuallyScrollableCached(current)) {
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
