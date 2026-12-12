<script setup lang="ts">
import { createStreamingTextFade } from 'markstream-core'
import { getCurrentScope, inject, onScopeDispose, shallowRef, useAttrs, watch } from 'vue'
import {
  getCachedSelection,
  hasActiveSelection,
  hasSelectionRange,
  invalidateSelectionState,
} from '../../utils/selectionState'

const props = defineProps<{
  node: {
    type: 'text'
    content: string
    raw: string
    center?: boolean
  }
}>()
defineEmits(['copy'])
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

function isFadeEnabled() {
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

type FadeController = ReturnType<typeof createStreamingTextFade>
type FadeSegment = ReturnType<FadeController['getSnapshot']>['segments'][number]

const EMPTY_SEGMENTS: FadeSegment[] = []
const SETTLED_APPENDS_COALESCE_THRESHOLD = 4

// Fast path: when mounted already settled (`final: true`) or with `fade: false`,
// render a single lightweight `<span class="text-node">`. When mounted on an
// open stream (`fade && !final`), render the exact streaming DOM structure but
// defer instantiating `createStreamingTextFade` and DOM/final watchers until
// either persisted state differs on remount or `props.node.content` actually
// mutates. Already-complete streaming blocks therefore allocate 0 fade
// controllers and 0 secondary watchers.
let lastRenderedContent = String(props.node.content ?? '')
const streamingMode = shallowRef(isFadeEnabled() && !isTextFinal())
const settledContent = shallowRef(lastRenderedContent)
const segments = shallowRef<FadeSegment[]>(EMPTY_SEGMENTS)
const settledTextEl = shallowRef<HTMLElement | null>(null)
const settledAppendsEl = shallowRef<HTMLElement | null>(null)
const streamedDeltaEls = shallowRef<HTMLElement[]>([])
const finalSuffix = shallowRef('')

let frozenSettledText = ''
let settledTextNode: Text | null = null
let pendingSelectedContent: string | null = null
let settleAfterSelection = false
let watchedSelectionDocument: Document | undefined
let controller: FadeController | null = null
let completedIds: Set<number> | null = null
let cleanupFrame = 0
let syncWatchStop: (() => void) | undefined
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
  settledContent.value = state.settledContent
  segments.value = state.segments
}

function selectionTouches(element: Element) {
  if (!hasSelectionRange())
    return false
  const selection = getCachedSelection()
  if (!selection || selection.rangeCount === 0)
    return false
  const { anchorNode, focusNode } = selection
  return (anchorNode != null && element.contains(anchorNode))
    || (focusNode != null && element.contains(focusNode))
}

function coalesceSettledAppends(appendsEl: HTMLElement) {
  // Keep final-drain chunks immutable so layout can retain the shaped prefix.
  if (isTextFinal())
    return
  if (appendsEl.childNodes.length <= SETTLED_APPENDS_COALESCE_THRESHOLD)
    return
  if (selectionTouches(appendsEl))
    return
  let merged = ''
  for (let index = 0; index < appendsEl.childNodes.length; index++)
    merged += appendsEl.childNodes[index]?.textContent ?? ''
  appendsEl.textContent = merged
}

function syncSettledText() {
  const el = settledTextEl.value
  if (!el)
    return
  const text = String(settledContent.value ?? '')
  const appendsEl = settledAppendsEl.value

  if (!settledTextNode) {
    // Adopt the existing text node (including one rendered by SSR) instead
    // of rewriting it.
    settledTextNode = el.firstChild as Text | null
    frozenSettledText = settledTextNode?.data ?? ''
  }

  if (!text.startsWith(frozenSettledText)) {
    // Non-prefix replacement (message changed): rebuild everything. Any
    // selection anchored in the old content is gone with the content itself.
    el.textContent = text
    settledTextNode = el.firstChild as Text | null
    if (appendsEl)
      appendsEl.textContent = ''
    frozenSettledText = text
    return
  }

  if (!settledTextNode && text) {
    // First content write — this node is now frozen forever.
    el.textContent = text
    settledTextNode = el.firstChild as Text | null
    frozenSettledText = text
    return
  }

  if (text.length > frozenSettledText.length && appendsEl) {
    // Keep the initial text frozen. An unselected final tail can grow in place.
    const delta = text.slice(frozenSettledText.length)
    const tail = appendsEl.lastChild
    if (isTextFinal() && tail?.nodeType === 3 && !selectionTouches(appendsEl))
      (tail as Text).appendData(delta)
    else
      appendsEl.appendChild(document.createTextNode(delta))
    frozenSettledText = text
    coalesceSettledAppends(appendsEl)
  }
}

function selectionIntersectsDelta() {
  if (!streamedDeltaEls.value.length || !hasActiveSelection())
    return false
  const selection = getCachedSelection()
  if (!selection || selection.isCollapsed)
    return false
  for (let index = 0; index < selection.rangeCount; index++) {
    const range = selection.getRangeAt(index)
    if (streamedDeltaEls.value.some(element => range.intersectsNode(element)))
      return true
  }
  return false
}

function deferSelectedFinish() {
  const selected = selectionIntersectsDelta()
  if (selected) {
    settleAfterSelection = true
    watchSelectionRelease()
  }
  return selected
}

function finish(id: number, defer = false) {
  if (!controller)
    return
  controller.finish(id, defer)
  publishControllerState()
}

function queueFinish(id: number, shouldDefer?: () => boolean) {
  if (!controller)
    return
  if (!completedIds)
    completedIds = new Set<number>()
  completedIds.add(id)
  if (cleanupFrame)
    return
  // Native animationend events arrive separately. Reclaim their word spans in
  // one Vue commit, instead of patching the paragraph after every event.
  cleanupFrame = requestAnimationFrame(() => {
    cleanupFrame = 0
    if (!controller || !completedIds)
      return
    for (const completedId of completedIds)
      controller.finish(completedId, true)
    completedIds.clear()
    if (!shouldDefer?.())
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

function settleFinished() {
  if (!controller)
    return
  controller.settleFinished()
  publishControllerState()
}

function finishSegment(id: number) {
  finish(id, deferSelectedFinish())
}

function updateController(content: string, persistedContent: string | undefined, enabled: boolean) {
  if (!controller)
    return
  if (!enabled)
    cancelQueuedFinish()
  // Hidden tabs can postpone animationend; keep background updates static
  // rather than accumulating active word nodes until the tab is visible.
  const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
  controller.update(content, persistedContent, enabled && visible)
  publishControllerState()
}

function applyStreamingUpdate(normalized: string, persistedOverride?: string) {
  const key = readStreamStateKey()
  const persisted = persistedOverride !== undefined
    ? persistedOverride
    : (key ? inheritedTextStreamState?.get(key) : undefined)
  updateController(normalized, persisted, isFadeEnabled() && !isTextFinal())
  lastRenderedContent = normalized
  if (key)
    inheritedTextStreamState?.set(key, normalized)
}

function handleStreamingContentUpdate(normalized: string) {
  const final = isTextFinal()
  if (final && scheduleFinalCleanup && segments.value.length
    && normalized === settledContent.value + segments.value.map(segment => segment.content).join('')) {
    const segment = segments.value.find(segment => !segment.finished)
    if (segment) {
      finishAll(true)
      scheduleFinalCleanup(() => {
        if (alive)
          finishSegment(segment.id)
      })
    }
    return
  }
  if (selectionIntersectsDelta()) {
    const rendered = final
      ? settledContent.value + segments.value.map(segment => segment.content).join('')
      : ''
    if (!final || normalized.startsWith(rendered)) {
      pendingSelectedContent = normalized
      // Keep selected nodes untouched, but reveal the final suffix immediately.
      finalSuffix.value = final ? normalized.slice(rendered.length) : ''
      watchSelectionRelease()
      return
    }
  }
  finalSuffix.value = ''
  pendingSelectedContent = null
  settleAfterSelection = false
  applyStreamingUpdate(normalized)
}

function ensureStreamingController(seedContent: string) {
  if (controller)
    return controller

  controller = createStreamingTextFade(seedContent)
  const attachWatchers = () => {
    // Adopt the existing mounted `settledTextEl.firstChild` BEFORE any mutation
    // update runs so selection anchored in initial settled text is preserved.
    if (!syncWatchStop)
      syncWatchStop = watch([settledContent, settledTextEl, settledAppendsEl], syncSettledText, { immediate: true })
    if (!stateWatchStop) {
      stateWatchStop = watch(
        [readStreamStateKey, isFadeEnabled, () => segments.value.length > 0 && isTextFinal()],
        () => {
          if (!streamingMode.value)
            return
          handleStreamingContentUpdate(String(props.node.content ?? ''))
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

// Initial mount: record `markstreamTextStreamState` and only allocate the fade
// controller immediately if persisted state differs from the initial content
// (e.g. virtual-window remount or split inline chunk).
if (streamingMode.value) {
  const key = readStreamStateKey()
  const persisted = key ? inheritedTextStreamState?.get(key) : undefined
  if (persisted !== undefined && persisted !== lastRenderedContent) {
    ensureStreamingController(lastRenderedContent)
    applyStreamingUpdate(lastRenderedContent, persisted)
  }
  else if (key) {
    inheritedTextStreamState?.set(key, lastRenderedContent)
  }
}

// Template-bound value: rendered by SSR and never changed once streamingMode is
// active, so Vue never patches this text node after mount (patching would mutate
// it and collapse a selection). All client updates flow through syncSettledText.
let frozenTemplateContent = settledContent.value

function promoteToStreamingMode() {
  if (streamingMode.value)
    return
  frozenTemplateContent = lastRenderedContent
  settledContent.value = lastRenderedContent
  streamingMode.value = true
  const key = readStreamStateKey()
  const persisted = key ? inheritedTextStreamState?.get(key) : undefined
  if (persisted !== undefined && persisted !== lastRenderedContent) {
    ensureStreamingController(lastRenderedContent)
    applyStreamingUpdate(lastRenderedContent, persisted)
  }
  else if (key) {
    inheritedTextStreamState?.set(key, lastRenderedContent)
  }
  promoteWatchStop?.()
  promoteWatchStop = undefined
}

if (!streamingMode.value) {
  promoteWatchStop = watch(
    () => isFadeEnabled() && !isTextFinal(),
    (active) => {
      if (active)
        promoteToStreamingMode()
    },
  )
}

watch(
  () => props.node.content,
  (next) => {
    const normalized = String(next ?? '')
    if (!streamingMode.value) {
      if (isFadeEnabled() && !isTextFinal()) {
        promoteToStreamingMode()
      }
      else {
        lastRenderedContent = normalized
        return
      }
    }
    if (!controller) {
      if (normalized === lastRenderedContent) {
        const key = readStreamStateKey()
        if (key)
          inheritedTextStreamState?.set(key, normalized)
        return
      }
      ensureStreamingController(lastRenderedContent)
    }
    handleStreamingContentUpdate(normalized)
  },
)

function handleSelectionChange() {
  invalidateSelectionState()
  if (selectionIntersectsDelta())
    return
  stopWatchingSelectionRelease()
  if (pendingSelectedContent != null) {
    const pending = pendingSelectedContent
    pendingSelectedContent = null
    finalSuffix.value = ''
    settleAfterSelection = false
    applyStreamingUpdate(pending)
    settleFinished()
  }
  else if (settleAfterSelection) {
    settleAfterSelection = false
    settleFinished()
  }
}

function watchSelectionRelease() {
  if (watchedSelectionDocument)
    return
  watchedSelectionDocument = document
  watchedSelectionDocument.addEventListener('selectionchange', handleSelectionChange)
}

function stopWatchingSelectionRelease() {
  watchedSelectionDocument?.removeEventListener('selectionchange', handleSelectionChange)
  watchedSelectionDocument = undefined
}

onScopeDispose(() => {
  alive = false
  cancelQueuedFinish()
  syncWatchStop?.()
  stateWatchStop?.()
  promoteWatchStop?.()
  stopWatchingSelectionRelease()
})
</script>

<template>
  <span
    v-if="!streamingMode"
    :class="[node.center ? 'text-node-center' : '']"
    class="text-node"
  >{{ node.content }}</span>
  <span
    v-else
    :class="[node.center ? 'text-node-center' : '']"
    class="text-node"
  >
    <span
      v-show="settledContent !== ''"
      ref="settledTextEl"
    >{{ frozenTemplateContent }}</span>
    <span
      v-show="settledContent !== ''"
      ref="settledAppendsEl"
    />
    <span
      v-for="segment in segments"
      :key="segment.id"
      ref="streamedDeltaEls"
      :class="isTextFinal() || segment.finished ? 'text-node-stream-final' : 'text-node-stream-delta'"
      @animationend="queueFinish(segment.id, deferSelectedFinish)"
    >
      {{ segment.content }}
    </span>{{ finalSuffix }}
  </span>
</template>

<style scoped>
.text-node {
  display: inline;
  font-weight: inherit;
  vertical-align: baseline;
}
.text-node-center {
  display: inline-flex;
  justify-content: center;
  width: 100%;
}
.text-node-stream-delta {
  animation: text-node-stream-update-fade var(--stream-update-fade-duration, var(--fade-duration, 700ms))
    var(--stream-update-fade-ease, var(--fade-ease, cubic-bezier(0.37, 0.55, 0.86, 0.88))) both;
}

.text-node-stream-final {
  animation: none !important;
  opacity: 1;
}

@keyframes text-node-stream-update-fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .text-node-stream-delta {
    animation-duration: 0s !important;
  }
}
</style>
