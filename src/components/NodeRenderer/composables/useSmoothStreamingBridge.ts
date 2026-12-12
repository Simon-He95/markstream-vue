import type { ComputedRef } from 'vue'
import type { NodeRendererProps } from '../../../types/node-renderer-props'
import { createRendererStreamBridge, RENDERER_STREAM_DEFAULTS } from 'markstream-core'
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue'
import { useSmoothMarkdownStream } from '../../../composables/useSmoothMarkdownStream'
import { isTypewriterEnabled } from '../../../utils/typewriter'

type RendererParseOptions = NonNullable<NodeRendererProps['parseOptions']>

export interface SmoothStreamingBridgeOptions {
  isClient: boolean
  inheritedSmoothStreaming?: { value?: boolean }
  measureFinalCommit?: () => void
}

export interface SmoothStreamingBridge {
  smoothStream: ReturnType<typeof useSmoothMarkdownStream>
  smoothStreamingEligible: ComputedRef<boolean>
  smoothStreamingEnabled: ComputedRef<boolean>
  renderContent: ComputedRef<string>
  requestedFinal: ComputedRef<boolean | undefined>
  effectiveFinal: ComputedRef<boolean | undefined>
  scheduleFinalCleanup: (work: () => void) => void
}

export function useSmoothStreamingBridge(
  props: Readonly<NodeRendererProps>,
  options: SmoothStreamingBridgeOptions,
): SmoothStreamingBridge {
  const flush = props.smoothStreamingOptions?.flushOnFinish !== false
  const finalReady = ref(false)

  let smoothStreamInstance: ReturnType<typeof useSmoothMarkdownStream> | null = null
  let bridgeInstance: ReturnType<typeof createRendererStreamBridge> | null = null

  function ensureStreamBridge() {
    if (bridgeInstance && smoothStreamInstance)
      return { smoothStream: smoothStreamInstance, bridge: bridgeInstance }

    const smoothStream = useSmoothMarkdownStream({
      ...RENDERER_STREAM_DEFAULTS,
      ...props.smoothStreamingOptions,
      // Animated streams must also pace large chunks instead of revealing a
      // whole paragraph in the same animation frame.
      burstInitialContent: props.fade === false && !isTypewriterEnabled(props.typewriter),
    })
    const bridge = createRendererStreamBridge({
      ...smoothStream,
      getSnapshot: () => ({ source: smoothStream.source.value, pendingChars: smoothStream.pendingChars.value, caughtUp: smoothStream.caughtUp.value }),
    }, {
      flushOnFinish: flush,
      commit: async (work) => {
        work()
        await nextTick()
      },
      measure: options.measureFinalCommit,
      onReady: (value) => { finalReady.value = value },
    })
    smoothStreamInstance = smoothStream
    bridgeInstance = bridge
    return { smoothStream, bridge }
  }

  onScopeDispose(() => {
    bridgeInstance?.dispose()
  })

  const smoothStreamingEligible = computed(() => {
    if (props.smoothStreaming === false)
      return false

    if (props.nodes?.length)
      return false

    // Nested renderers should not double-pace content unless explicitly opted in.
    if (props.smoothStreaming !== true && options.inheritedSmoothStreaming?.value)
      return false

    if (props.smoothStreaming === true)
      return true

    // auto mode: enable only for typewriter or incremental mode.
    return isTypewriterEnabled(props.typewriter)
      || (props.maxLiveNodes ?? 0) <= 0
  })

  // Prevent pacing initial static content on first client render.
  // This avoids SSR hydration mismatch and blank flash.
  const hasMountedForSmoothStreaming = ref(
    !options.isClient || props.smoothStreaming === true,
  )

  onMounted(() => {
    hasMountedForSmoothStreaming.value = true
  })

  const smoothStreamingEnabled = computed(() => {
    return hasMountedForSmoothStreaming.value && smoothStreamingEligible.value
  })

  const renderContent = computed(() => {
    if (!smoothStreamingEnabled.value)
      return props.content ?? ''
    return ensureStreamBridge().smoothStream.visible.value
  })

  const requestedFinal = computed<boolean | undefined>(() => {
    const base = (props.parseOptions ?? {}) as RendererParseOptions
    return props.final ?? base.final
  })

  const effectiveFinal = computed<boolean | undefined>(() => {
    const finalRequested = requestedFinal.value

    if (smoothStreamingEnabled.value && finalRequested != null) {
      if (!bridgeInstance || !smoothStreamInstance)
        return finalRequested
      return finalRequested ? finalReady.value && smoothStreamInstance.caughtUp.value : false
    }

    return finalRequested
  })

  function syncStreamBridge(content: string | undefined) {
    const hasNodes = !!props.nodes?.length
    const enabled = smoothStreamingEnabled.value
    const finalRequested = requestedFinal.value
    // Fast path for nested `:nodes` renderers and renderers where smooth
    // streaming is not eligible (e.g. `smoothStreaming: false`, default
    // `maxLiveNodes > 0` non-typewriter): skip allocating smooth-stream +
    // bridge state completely. When `smoothStreamingEligible` IS true, seed
    // the bridge before mount so initial static content is never paced on
    // the post-mount transition.
    if (!bridgeInstance && (hasNodes || (!enabled && !smoothStreamingEligible.value))) {
      finalReady.value = !hasNodes && finalRequested === true
      return
    }
    ensureStreamBridge().bridge.update(content ?? '', hasNodes, enabled, finalRequested, props.fade !== false)
  }

  // Dedicated single-source watcher on `props.content` avoids allocating a
  // 4-element tuple array on every streaming token chunk.
  watch(
    () => props.content,
    (content) => {
      syncStreamBridge(content)
    },
  )

  // Runs on setup (`immediate: true`) and only on nodes / smooth / final
  // transitions — never per token.
  watch(
    [() => props.nodes, smoothStreamingEnabled, requestedFinal],
    () => {
      syncStreamBridge(props.content)
    },
    { immediate: true },
  )

  return {
    get smoothStream() {
      return ensureStreamBridge().smoothStream
    },
    smoothStreamingEligible,
    smoothStreamingEnabled,
    renderContent,
    requestedFinal,
    effectiveFinal,
    scheduleFinalCleanup: (work: () => void) => {
      if (!bridgeInstance) {
        work()
        return
      }
      bridgeInstance.scheduleCleanup(work)
    },
  }
}
