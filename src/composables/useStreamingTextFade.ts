import type { Ref, ShallowRef } from 'vue'
import { createStreamingTextFade } from 'markstream-core'
import { getCurrentScope, inject, onScopeDispose, ref, shallowRef, useAttrs, watch } from 'vue'

export type StreamingFadeSegment = ReturnType<ReturnType<typeof createStreamingTextFade>['getSnapshot']>['segments'][number]

function isFadeEnabled(attrs: Record<string, unknown>, inherited?: { value?: boolean }): boolean {
  const raw = attrs.fade
  if (raw === '' || raw === true || raw === 'true')
    return true
  if (raw === false || raw === 'false')
    return false
  return typeof inherited?.value === 'boolean' ? inherited.value : true
}

function getStreamStateKeyFromAttrs(attrs: Record<string, unknown>): string {
  const raw = attrs['index-key'] ?? attrs.indexKey
  return raw == null || raw === '' ? '' : String(raw)
}

export function useStreamingTextFade(
  initialContent: string,
  settledTarget?: Ref<string>,
  segmentsTarget?: ShallowRef<StreamingFadeSegment[]>,
) {
  const controller = createStreamingTextFade(initialContent)
  const settledContent = settledTarget ?? ref(initialContent)
  const segments = segmentsTarget ?? shallowRef(controller.getSnapshot().segments)
  const completedIds = new Set<number>()
  let cleanupFrame = 0
  function cancelQueuedFinish() {
    if (cleanupFrame)
      cancelAnimationFrame(cleanupFrame)
    cleanupFrame = 0
    completedIds.clear()
  }
  onScopeDispose(cancelQueuedFinish)
  function publish() {
    const state = controller.getSnapshot()
    settledContent.value = state.settledContent
    segments.value = state.segments
  }
  function update(content: string, persistedContent: string | undefined, enabled: boolean) {
    if (!enabled)
      cancelQueuedFinish()
    // Hidden tabs can postpone animationend; keep background updates static
    // rather than accumulating active word nodes until the tab is visible.
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
    controller.update(content, persistedContent, enabled && visible)
    publish()
  }
  function finish(id: number, defer = false) {
    controller.finish(id, defer)
    publish()
  }
  function queueFinish(id: number, shouldDefer?: () => boolean) {
    completedIds.add(id)
    if (cleanupFrame)
      return
    // Native animationend events arrive separately. Reclaim their word spans in
    // one Vue commit, instead of patching the paragraph after every event.
    cleanupFrame = requestAnimationFrame(() => {
      cleanupFrame = 0
      for (const completedId of completedIds)
        controller.finish(completedId, true)
      completedIds.clear()
      if (!shouldDefer?.())
        controller.settleFinished()
      publish()
    })
  }
  function settleFinished() {
    controller.settleFinished()
    publish()
  }
  function finishAll(defer = false) {
    cancelQueuedFinish()
    controller.finishAll(defer)
    publish()
  }
  return { settledContent, segments, update, finish, queueFinish, finishAll, settleFinished }
}

export interface LazyStreamingTextFadeOptions {
  keepSettledDom?: boolean
  onControllerInit?: (settledContent: ShallowRef<string>, isTextFinal: () => boolean) => void
  onBeforeUpdate?: (normalized: string, final: boolean) => boolean
  onFinishSegment?: (id: number, finish: (id: number, defer?: boolean) => void) => void
  onDispose?: () => void
}

const EMPTY_SEGMENTS: StreamingFadeSegment[] = []

export function useLazyStreamingTextFade(
  readContent: () => string,
  options?: LazyStreamingTextFadeOptions,
) {
  const attrs = useAttrs()
  const inheritedFade = inject<{ value?: boolean } | undefined>('markstreamFade', undefined)
  const inheritedTextFinal = inject<{ value?: boolean } | undefined>('markstreamTextFinal', undefined)
  const scheduleFinalCleanup = inject<((work: () => void) => void) | undefined>('markstreamFinalCleanup', undefined)
  const inheritedTextStreamState = inject<Map<string, string> | undefined>('markstreamTextStreamState', undefined)
  const effectScope = getCurrentScope()

  let alive = true

  function isTextFinal() {
    return inheritedTextFinal?.value === true
  }

  function checkFadeEnabled() {
    return isFadeEnabled(attrs, inheritedFade)
  }

  function getStreamStateKey() {
    return getStreamStateKeyFromAttrs(attrs)
  }

  let lastRendered = readContent()
  const startsStreaming = checkFadeEnabled() && !isTextFinal()
  const streamingMode = shallowRef(startsStreaming || options?.keepSettledDom === true)
  const settledContent = shallowRef(lastRendered)
  const segments = shallowRef<StreamingFadeSegment[]>(EMPTY_SEGMENTS)

  let fade: ReturnType<typeof useStreamingTextFade> | null = null
  let stateWatchStop: (() => void) | undefined
  let promoteWatchStop: (() => void) | undefined

  function applyStreamingUpdate(normalized: string, persistedOverride?: string) {
    const key = getStreamStateKey()
    const persisted = persistedOverride !== undefined
      ? persistedOverride
      : (key ? inheritedTextStreamState?.get(key) : undefined)
    fade?.update(normalized, persisted, checkFadeEnabled() && !isTextFinal())
    lastRendered = normalized
    if (key)
      inheritedTextStreamState?.set(key, normalized)
  }

  function handleStreamingUpdate(normalized: string) {
    const final = isTextFinal()
    if (final && scheduleFinalCleanup && segments.value.length
      && normalized === settledContent.value + segments.value.map(segment => segment.content).join('')) {
      const segment = segments.value.find(segment => !segment.finished)
      if (segment) {
        fade?.finishAll(true)
        scheduleFinalCleanup(() => {
          if (!alive)
            return
          if (options?.onFinishSegment)
            options.onFinishSegment(segment.id, finish)
          else
            fade?.finish(segment.id)
        })
      }
      return
    }
    if (options?.onBeforeUpdate?.(normalized, final))
      return
    applyStreamingUpdate(normalized)
  }

  function finish(id: number, defer = false) {
    fade?.finish(id, defer)
  }

  function ensureStreamingController(seed: string) {
    if (fade)
      return fade

    const init = () => {
      const instance = useStreamingTextFade(seed, settledContent, segments)
      options?.onControllerInit?.(settledContent, isTextFinal)
      if (!stateWatchStop) {
        stateWatchStop = watch(
          [getStreamStateKey, checkFadeEnabled, () => segments.value.length > 0 && isTextFinal()],
          () => {
            if (streamingMode.value)
              handleStreamingUpdate(readContent())
          },
        )
      }
      return instance
    }

    fade = effectScope ? (effectScope.run(init) ?? init()) : init()
    return fade
  }

  function syncStreamState(animate: boolean) {
    if (!inheritedTextStreamState)
      return
    const key = getStreamStateKey()
    if (!key)
      return
    const persisted = animate ? inheritedTextStreamState.get(key) : undefined
    if (persisted !== undefined && persisted !== lastRendered) {
      ensureStreamingController(lastRendered)
      applyStreamingUpdate(lastRendered, persisted)
    }
    else {
      inheritedTextStreamState.set(key, lastRendered)
    }
  }

  // A finalized remount already displays the full text, even if a previous mount left a shorter prefix.
  syncStreamState(startsStreaming)

  function promoteToStreamingMode() {
    if (streamingMode.value)
      return
    settledContent.value = lastRendered
    streamingMode.value = true
    syncStreamState(true)
    promoteWatchStop?.()
    promoteWatchStop = undefined
  }

  if (!streamingMode.value) {
    promoteWatchStop = watch(
      () => checkFadeEnabled() && !isTextFinal(),
      (active) => {
        if (active)
          promoteToStreamingMode()
      },
    )
  }

  watch(readContent, (normalized) => {
    if (!streamingMode.value) {
      if (checkFadeEnabled() && !isTextFinal()) {
        promoteToStreamingMode()
      }
      else {
        lastRendered = normalized
        syncStreamState(false)
        return
      }
    }
    if (!fade) {
      if (normalized === lastRendered) {
        const key = getStreamStateKey()
        if (key)
          inheritedTextStreamState?.set(key, normalized)
        return
      }
      ensureStreamingController(lastRendered)
    }
    handleStreamingUpdate(normalized)
  })

  onScopeDispose(() => {
    alive = false
    stateWatchStop?.()
    promoteWatchStop?.()
    options?.onDispose?.()
  })

  return {
    streamingMode,
    settledContent,
    segments,
    isTextFinal,
    isFadeEnabled: checkFadeEnabled,
    applyStreamingUpdate,
    finish,
    queueFinish(id: number, shouldDefer?: () => boolean) {
      fade?.queueFinish(id, shouldDefer)
    },
    settleFinished() {
      fade?.settleFinished()
    },
  }
}
