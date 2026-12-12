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
  primeCleanFrame: () => void
  disposeViewportRoot: () => void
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
  return Math.ceil(element.scrollHeight) > Math.ceil(element.clientHeight) + 1
}

const BUILTIN_NON_SCROLL_TAGS = new Set([
  'P',
  'UL',
  'OL',
  'LI',
  'TABLE',
  'THEAD',
  'TBODY',
  'TR',
  'TD',
  'TH',
  'BLOCKQUOTE',
  'PRE',
  'CODE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
])

const BUILTIN_NON_SCROLL_CLASSES = [
  'node-slot',
  'node-content',
  'code-block-container',
  'code-block-loading',
  'code-editor-container',
  'math-block',
  'table-node-wrapper',
  'paragraph-node',
  'list-node',
  'list-item-node',
  'blockquote-node',
  'heading-node',
  'admonition-node',
  'vmr-container',
] as const

function isBuiltinNonVerticalScrollWrapper(element: HTMLElement) {
  if (element.style?.overflow || element.style?.overflowY)
    return false
  if (BUILTIN_NON_SCROLL_TAGS.has(element.tagName))
    return true
  const classList = element.classList
  if (!classList || classList.length === 0)
    return false
  for (let i = 0; i < BUILTIN_NON_SCROLL_CLASSES.length; i++) {
    if (classList.contains(BUILTIN_NON_SCROLL_CLASSES[i]!))
      return true
  }
  return false
}

function isTestRuntime() {
  if (typeof globalThis === 'undefined' || !('process' in globalThis))
    return false
  const globalProcess = Reflect.get(globalThis, 'process') as { env?: { NODE_ENV?: string, VITEST?: string } } | undefined
  return globalProcess?.env?.NODE_ENV === 'test' || Boolean(globalProcess?.env?.VITEST)
}

function getElementClassKey(element: HTMLElement) {
  return typeof element.className === 'string'
    ? element.className
    : String(element.className ?? '')
}

interface AncestorStyleEntry {
  el: HTMLElement
  parent: HTMLElement | null
  className: string
  overflow: string
  overflowY: string
}

export function useViewportRoot(
  containerRef: Ref<HTMLElement | undefined>,
  options: ViewportRootOptions,
): ViewportRootController {
  // Per-frame (rAF in browsers, microtask in tests) memoization for both
  // ancestor viewport-root walks and candidate scrollability checks, avoiding
  // repeated getComputedStyle + scrollHeight/clientHeight reads while never
  // permanently caching `null` before content overflows.
  const frameRootCache = new Map<HTMLElement, HTMLElement | null>()
  const frameScrollableCache = new Map<HTMLElement, boolean>()
  let cachedFrameRootContainer: HTMLElement | undefined
  let frameCacheClearScheduled = false
  let frameClearRafId: number | null = null

  function clearFrameCaches() {
    frameClearRafId = null
    frameRootCache.clear()
    frameScrollableCache.clear()
    frameCacheClearScheduled = false
  }

  function cancelScheduledFrameCacheClear() {
    if (frameClearRafId != null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function')
      window.cancelAnimationFrame(frameClearRafId)
    frameClearRafId = null
    frameCacheClearScheduled = false
  }

  function scheduleFrameCacheClear() {
    if (frameCacheClearScheduled)
      return
    frameCacheClearScheduled = true
    if (!isTestRuntime() && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
      frameClearRafId = window.requestAnimationFrame(clearFrameCaches)
    else
      queueMicrotask(clearFrameCaches)
  }

  // Per-element cache for `hasOverflowScrollStyle` validated against className
  // and inline overflow/overflowY (avoiding `style.cssText` serialization of
  // dozens of CSS custom properties).
  const overflowStyleCache = new WeakMap<
    HTMLElement,
    { className: string, overflow: string, overflowY: string, result: boolean }
  >()
  // Secondary selector-key cache for sibling custom elements with named classes
  // and no inline overflow/overflowY inside the same renderer container.
  const classOverflowStyleCache = new Map<string, boolean>()

  function hasOverflowScrollStyleCached(element: HTMLElement, allowClassCache = false) {
    const className = getElementClassKey(element)
    const overflow = element.style?.overflow ?? ''
    const overflowY = element.style?.overflowY ?? ''
    const cached = overflowStyleCache.get(element)
    if (
      cached
      && cached.className === className
      && cached.overflow === overflow
      && cached.overflowY === overflowY
    ) {
      return cached.result
    }

    if (allowClassCache && !overflow && !overflowY && className) {
      const selectorKey = `${element.tagName}\0${className}\0${element.id || ''}`
      const classCached = classOverflowStyleCache.get(selectorKey)
      if (classCached !== undefined) {
        overflowStyleCache.set(element, { className, overflow, overflowY, result: classCached })
        return classCached
      }
      const result = hasOverflowScrollStyle(window.getComputedStyle(element))
      if (classOverflowStyleCache.size >= 256)
        classOverflowStyleCache.clear()
      classOverflowStyleCache.set(selectorKey, result)
      overflowStyleCache.set(element, { className, overflow, overflowY, result })
      return result
    }

    const result = hasOverflowScrollStyle(window.getComputedStyle(element))
    overflowStyleCache.set(element, { className, overflow, overflowY, result })
    return result
  }

  function isActuallyScrollableCached(element: HTMLElement) {
    const cached = frameScrollableCache.get(element)
    if (cached !== undefined)
      return cached

    const result = isActuallyScrollableElement(element)
    frameScrollableCache.set(element, result)
    scheduleFrameCacheClear()
    return result
  }

  // Cached overflow-scroll candidate ancestors for `containerRef.value`,
  // validated against ancestor parent links, className, and inline overflow.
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
        || getElementClassKey(entry.el) !== entry.className
        || (entry.el.style?.overflow ?? '') !== entry.overflow
        || (entry.el.style?.overflowY ?? '') !== entry.overflowY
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
      const className = getElementClassKey(current)
      const overflow = current.style?.overflow ?? ''
      const overflowY = current.style?.overflowY ?? ''
      chain.push({ el: current, parent, className, overflow, overflowY })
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

  // Per-root cache for `isReverseFlexScrollRoot` validated against className,
  // inline display, and inline flexDirection (avoiding `style.cssText`).
  const reverseFlexCache = new WeakMap<
    HTMLElement,
    { className: string, display: string, flexDirection: string, result: boolean }
  >()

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

    if (cachedFrameRootContainer !== container) {
      frameRootCache.clear()
      classOverflowStyleCache.clear()
      cachedFrameRootContainer = container
    }

    if (container && base === container)
      return resolveContainerViewportRoot(container)

    if (frameRootCache.has(base))
      return frameRootCache.get(base) ?? null

    const doc = base.ownerDocument || document
    const rootScrollable = doc.scrollingElement || doc.documentElement
    const insideContainer = Boolean(container && container.contains(base))

    const visited: HTMLElement[] = []
    let current: HTMLElement | null = base
    let found: HTMLElement | null = null

    while (current) {
      if (container && current === container) {
        found = resolveContainerViewportRoot(container)
        break
      }

      if (frameRootCache.has(current)) {
        found = frameRootCache.get(current) ?? null
        break
      }

      if (current === doc.body || current === rootScrollable)
        break

      // Skip getComputedStyle + scrollHeight on built-in Markstream structural
      // wrappers strictly inside the renderer when no inline overflow is set.
      if (insideContainer && isBuiltinNonVerticalScrollWrapper(current)) {
        visited.push(current)
        current = current.parentElement
        continue
      }

      if (hasOverflowScrollStyleCached(current, insideContainer) && isActuallyScrollableCached(current)) {
        found = current
        frameRootCache.set(current, current)
        break
      }

      visited.push(current)
      current = current.parentElement
    }

    for (let i = 0; i < visited.length; i++)
      frameRootCache.set(visited[i]!, found)
    scheduleFrameCacheClear()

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

    const className = getElementClassKey(root)
    const display = root.style?.display ?? ''
    const flexDirection = root.style?.flexDirection ?? ''
    const cached = reverseFlexCache.get(root)
    if (
      cached
      && cached.className === className
      && cached.display === display
      && cached.flexDirection === flexDirection
    ) {
      return cached.result
    }

    try {
      const style = window.getComputedStyle(root)
      const computedDisplay = (style.display || '').toLowerCase()
      const result = computedDisplay.includes('flex')
        && (style.flexDirection || '').toLowerCase().endsWith('reverse')

      reverseFlexCache.set(root, { className, display, flexDirection, result })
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

  function primeCleanFrame() {
    cancelScheduledFrameCacheClear()
    frameRootCache.clear()
    frameScrollableCache.clear()
    const container = containerRef.value
    if (container)
      resolveContainerViewportRoot(container)
  }

  function disposeViewportRoot() {
    cancelScheduledFrameCacheClear()
    frameRootCache.clear()
    frameScrollableCache.clear()
    classOverflowStyleCache.clear()
    cachedContainerEl = null
    cachedAncestorChain = []
    cachedScrollCandidates = []
  }

  return {
    resolveViewportRoot,
    resolveScrollContainer,
    isReverseFlexScrollRoot,
    getNormalizedScrollTop,
    getOffsetTopWithinRoot,
    primeCleanFrame,
    disposeViewportRoot,
  }
}
