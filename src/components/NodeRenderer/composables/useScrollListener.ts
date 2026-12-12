import type { ComputedRef, Ref } from 'vue'

export interface ScrollListenerOptions {
  isClient: boolean
  virtualizationEnabled: ComputedRef<boolean>
  listenerEnabled?: ComputedRef<boolean>
  scrollRootElement: Ref<HTMLElement | null>
  resolveScrollContainer: (node?: HTMLElement | null) => HTMLElement | null
  scheduleFocusSync: (options?: { immediate?: boolean }) => void
  onScroll?: () => void
  getScrollTop?: (root: HTMLElement) => number
  getInitialScrollTop?: (root: HTMLElement) => number | null
  requestFrame?: typeof window.requestAnimationFrame | null
  cancelFrame?: typeof window.cancelAnimationFrame | null
}

export interface ScrollListener {
  cleanupScrollListener: () => void
  setupScrollListener: () => void
  cancelPendingScrollObservation: () => void
}

export function useScrollListener(
  options: ScrollListenerOptions,
): ScrollListener {
  const {
    isClient,
    virtualizationEnabled,
    listenerEnabled,
    scrollRootElement,
    resolveScrollContainer,
    scheduleFocusSync,
    onScroll,
  } = options

  let detachScrollHandler: (() => void) | null = null
  let lastObservedScrollTop: number | null = null
  let scrollObservationPending = false
  let scrollObservationRafId: number | null = null
  const requestFrame = options.requestFrame === undefined
    ? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
    : options.requestFrame
  const cancelFrame = options.cancelFrame === undefined
    ? (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)
    : options.cancelFrame

  function cancelPendingScrollObservation() {
    if (scrollObservationRafId != null) {
      cancelFrame?.(scrollObservationRafId)
      scrollObservationRafId = null
    }
    scrollObservationPending = false
  }

  function cleanupScrollListener() {
    cancelPendingScrollObservation()

    if (detachScrollHandler) {
      detachScrollHandler()
      detachScrollHandler = null
    }

    lastObservedScrollTop = null
    scrollRootElement.value = null
  }

  function isListenerEnabled() {
    return listenerEnabled?.value ?? virtualizationEnabled.value
  }

  function setupScrollListener() {
    if (!isClient)
      return

    if (!isListenerEnabled()) {
      cleanupScrollListener()
      return
    }

    const root = resolveScrollContainer()

    if (!root) {
      cleanupScrollListener()
      return
    }

    if (scrollRootElement.value === root && detachScrollHandler)
      return

    cleanupScrollListener()

    const initialScrollTop = options.getInitialScrollTop?.(root)
    lastObservedScrollTop = typeof initialScrollTop === 'number' && Number.isFinite(initialScrollTop)
      ? Math.max(0, Math.abs(initialScrollTop))
      : readObservedScrollTop(root)

    // Scroll events fire at input frequency (120Hz+) while the browser only
    // paints at 60fps, so reading scrollTop (a synchronous layout read) and
    // running the focus sync on every event is pure waste. Deduplicate into a
    // single observation per frame; the jump detection below compares the
    // previous frame's scrollTop, so semantics are unchanged.
    const scheduleScrollObservation = () => {
      if (scrollObservationPending)
        return
      scrollObservationPending = true
      const observe = () => {
        scrollObservationPending = false
        scrollObservationRafId = null
        if (virtualizationEnabled.value) {
          const options = resolveFocusSyncScheduleOptions(root)
          if (options)
            scheduleFocusSync(options)
          else
            scheduleFocusSync()
        }
      }
      if (requestFrame)
        scrollObservationRafId = requestFrame(observe)
      else
        observe()
    }

    const handler = () => {
      // Anchor release must stay synchronous: bottom-anchor restore logic can
      // run between the scroll event and the next frame, and releasing the
      // anchor first is what keeps the scroll position user-controlled.
      onScroll?.()
      if (virtualizationEnabled.value)
        scheduleScrollObservation()
    }

    root.addEventListener('scroll', handler, { passive: true })
    scrollRootElement.value = root

    detachScrollHandler = () => {
      root.removeEventListener('scroll', handler)
    }
  }

  function resolveFocusSyncScheduleOptions(root: HTMLElement) {
    const current = readObservedScrollTop(root)
    const previous = lastObservedScrollTop
    lastObservedScrollTop = current

    const immediateThreshold = Math.max(480, (root.clientHeight || 0) * 0.75)

    if (previous == null) {
      return current > immediateThreshold
        ? { immediate: true }
        : undefined
    }

    const jump = Math.abs(current - previous)

    return jump > immediateThreshold
      ? { immediate: true }
      : undefined
  }

  function readObservedScrollTop(root: HTMLElement) {
    const raw = options.getScrollTop
      ? options.getScrollTop(root)
      : root.scrollTop

    return Math.max(0, Number.isFinite(raw) ? Math.abs(raw) : 0)
  }

  return {
    cleanupScrollListener,
    setupScrollListener,
    cancelPendingScrollObservation,
  }
}
