<script setup lang="ts">
import { createStreamingTextFade } from 'markstream-core'
import { getCurrentScope, inject, onScopeDispose, shallowRef, useAttrs, watch } from 'vue'

const props = defineProps<{
  node: {
    type: 'inline_code'
    code: string
    raw: string
  }
}>()

const attrs = useAttrs()
const inheritedFade = inject<{ value?: boolean } | undefined>('markstreamFade', undefined)
const inheritedTextFinal = inject<{ value?: boolean } | undefined>('markstreamTextFinal', undefined)
const scheduleFinalCleanup = inject<((work: () => void) => void) | undefined>('markstreamFinalCleanup', undefined)
const inheritedTextStreamState = inject<Map<string, string> | undefined>('markstreamTextStreamState', undefined)
const effectScope = getCurrentScope()

let alive = true

function parseExplicitFade(raw: unknown): boolean | undefined {
  if (raw === '' || raw === true || raw === 'true')
    return true
  if (raw === false || raw === 'false')
    return false
  return undefined
}

function isTextFinal() {
  return inheritedTextFinal?.value === true
}

function isConfiguredFade() {
  const explicit = parseExplicitFade(attrs.fade)
  if (typeof explicit === 'boolean')
    return explicit
  if (typeof inheritedFade?.value === 'boolean')
    return inheritedFade.value
  return true
}

function readStreamStateKey() {
  const raw = attrs['index-key'] ?? attrs.indexKey
  if (raw == null || raw === '')
    return ''
  return String(raw)
}

function readCodeContent() {
  return String(props.node.code ?? '')
}

type FadeController = ReturnType<typeof createStreamingTextFade>
type FadeSegment = ReturnType<FadeController['getSnapshot']>['segments'][number]

const EMPTY_SEGMENTS: FadeSegment[] = []

// Fast path: when mounted already settled (`final: true`) or with `fade: false`,
// skip allocating the streaming fade controller until streaming fade actually
// activates. Even on an open stream (`fade && !final`), defer instantiating
// `createStreamingTextFade` until persisted state differs or `props.node.code`
// actually mutates. When `isConfiguredFade()` is true, always keep the inner
// `<span>` so cold `final: true` DOM matches streamed `outerHTML` 100%.
let lastRenderedCode = readCodeContent()
const streamingMode = shallowRef(isConfiguredFade() && !isTextFinal())
const settledCode = shallowRef(lastRenderedCode)
const segments = shallowRef<FadeSegment[]>(EMPTY_SEGMENTS)

let controller: FadeController | null = null
let completedIds: Set<number> | null = null
let cleanupFrame = 0
let stateWatchStop: (() => void) | undefined
let promoteWatchStop: (() => void) | undefined

function cancelQueuedFinish() {
  if (cleanupFrame) {
    cancelAnimationFrame(cleanupFrame)
    cleanupFrame = 0
  }
  completedIds?.clear()
}

function publishControllerState() {
  if (!controller)
    return
  const state = controller.getSnapshot()
  settledCode.value = state.settledContent
  segments.value = state.segments
}

function finish(id: number) {
  if (!controller)
    return
  controller.finish(id, false)
  publishControllerState()
}

function queueFinish(id: number) {
  if (!controller)
    return
  if (!completedIds)
    completedIds = new Set<number>()
  completedIds.add(id)
  if (cleanupFrame)
    return
  cleanupFrame = requestAnimationFrame(() => {
    cleanupFrame = 0
    if (!controller || !completedIds)
      return
    for (const completedId of completedIds)
      controller.finish(completedId, true)
    completedIds.clear()
    controller.settleFinished()
    publishControllerState()
  })
}

function finishAll(defer = false) {
  if (!controller)
    return
  cancelQueuedFinish()
  controller.finishAll(defer)
  publishControllerState()
}

function updateController(content: string, persistedContent: string | undefined, enabled: boolean) {
  if (!controller)
    return
  if (!enabled)
    cancelQueuedFinish()
  const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
  controller.update(content, persistedContent, enabled && visible)
  publishControllerState()
}

function applyStreamingUpdate(normalized: string, persistedOverride?: string) {
  const key = readStreamStateKey()
  const persisted = persistedOverride !== undefined
    ? persistedOverride
    : (key ? inheritedTextStreamState?.get(key) : undefined)
  updateController(normalized, persisted, isConfiguredFade() && !isTextFinal())
  lastRenderedCode = normalized
  if (key)
    inheritedTextStreamState?.set(key, normalized)
}

function handleStreamingCodeUpdate(normalized: string) {
  if (isTextFinal() && scheduleFinalCleanup && segments.value.length
    && normalized === settledCode.value + segments.value.map(segment => segment.content).join('')) {
    const segment = segments.value.find(segment => !segment.finished)
    if (segment) {
      finishAll(true)
      scheduleFinalCleanup(() => {
        if (alive)
          finish(segment.id)
      })
    }
    return
  }
  applyStreamingUpdate(normalized)
}

function ensureStreamingController(seedCode: string) {
  if (controller)
    return controller

  controller = createStreamingTextFade(seedCode)
  const attachWatchers = () => {
    if (!stateWatchStop) {
      stateWatchStop = watch(
        [readStreamStateKey, isConfiguredFade, () => segments.value.length > 0 && isTextFinal()],
        () => {
          if (!streamingMode.value)
            return
          handleStreamingCodeUpdate(readCodeContent())
        },
      )
    }
  }

  if (effectScope)
    effectScope.run(attachWatchers)
  else
    attachWatchers()

  return controller
}

if (streamingMode.value) {
  const key = readStreamStateKey()
  const persisted = key ? inheritedTextStreamState?.get(key) : undefined
  if (persisted !== undefined && persisted !== lastRenderedCode) {
    ensureStreamingController(lastRenderedCode)
    applyStreamingUpdate(lastRenderedCode, persisted)
  }
  else if (key) {
    inheritedTextStreamState?.set(key, lastRenderedCode)
  }
}

function promoteToStreamingMode() {
  if (streamingMode.value)
    return
  settledCode.value = lastRenderedCode
  streamingMode.value = true
  const key = readStreamStateKey()
  const persisted = key ? inheritedTextStreamState?.get(key) : undefined
  if (persisted !== undefined && persisted !== lastRenderedCode) {
    ensureStreamingController(lastRenderedCode)
    applyStreamingUpdate(lastRenderedCode, persisted)
  }
  else if (key) {
    inheritedTextStreamState?.set(key, lastRenderedCode)
  }
  promoteWatchStop?.()
  promoteWatchStop = undefined
}

if (!streamingMode.value) {
  promoteWatchStop = watch(
    () => isConfiguredFade() && !isTextFinal(),
    (active) => {
      if (active)
        promoteToStreamingMode()
    },
  )
}

watch(
  () => props.node.code,
  (next) => {
    const normalized = String(next ?? '')
    if (!streamingMode.value) {
      if (isConfiguredFade() && !isTextFinal()) {
        promoteToStreamingMode()
      }
      else {
        lastRenderedCode = normalized
        return
      }
    }
    if (!controller) {
      if (normalized === lastRenderedCode) {
        const key = readStreamStateKey()
        if (key)
          inheritedTextStreamState?.set(key, normalized)
        return
      }
      ensureStreamingController(lastRenderedCode)
    }
    handleStreamingCodeUpdate(normalized)
  },
)

onScopeDispose(() => {
  alive = false
  cancelQueuedFinish()
  stateWatchStop?.()
  promoteWatchStop?.()
})
</script>

<template>
  <code
    class="inline-code"
  >
    <template v-if="!isConfiguredFade()">{{ readCodeContent() }}</template>
    <template v-else-if="!streamingMode">
      <span v-if="readCodeContent()">{{ readCodeContent() }}</span>
    </template>
    <template v-else>
      <span v-if="settledCode">{{ settledCode }}</span>
      <span
        v-for="segment in segments"
        :key="segment.id"
        :class="segment.finished || isTextFinal() ? 'inline-code-stream-final' : 'inline-code-stream-delta'"
        @animationend="queueFinish(segment.id)"
      >
        {{ segment.content }}
      </span>
    </template>
  </code>
</template>

<style scoped>
.inline-code {
  display: inline;
  font-family: var(--ms-font-mono);
  font-size: 0.8125em;
  line-height: inherit;
  color: var(--inline-code-fg);
  background-color: var(--inline-code-bg);
  padding: 0.15em 0.35em;
  border-radius: 0.25em;
  white-space: normal;
  word-break: break-word;
  max-width: 100%;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}

.inline-code-stream-delta {
  animation: inline-code-stream-update-fade var(--stream-update-fade-duration, var(--fade-duration, 700ms))
    var(--stream-update-fade-ease, var(--fade-ease, cubic-bezier(0.37, 0.55, 0.86, 0.88))) both;
}

@keyframes inline-code-stream-update-fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .inline-code-stream-delta {
    animation-duration: 0s !important;
  }
}
</style>
