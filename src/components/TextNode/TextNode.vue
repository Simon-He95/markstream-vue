<script setup lang="ts">
import { computed, getCurrentScope, inject, onScopeDispose, ref, useAttrs, watch } from 'vue'
import { useStreamingTextFade } from '../../composables/useStreamingTextFade'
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
const textFinal = computed(() => inheritedTextFinal?.value === true)
const scheduleFinalCleanup = inject<((work: () => void) => void) | undefined>('markstreamFinalCleanup', undefined)
let alive = true
const inheritedTextStreamState = inject<Map<string, string> | undefined>('markstreamTextStreamState', undefined)
function parseExplicitFade(raw: unknown): boolean | undefined {
  if (raw === '' || raw === true || raw === 'true')
    return true
  if (raw === false || raw === 'false')
    return false
  return undefined
}
const explicitFade = computed<boolean | undefined>(() => parseExplicitFade(attrs.fade))
const fadeEnabled = computed(() => {
  if (typeof explicitFade.value === 'boolean')
    return explicitFade.value
  if (typeof inheritedFade?.value === 'boolean')
    return inheritedFade.value
  return true
})
const streamStateKey = computed(() => {
  const raw = attrs['index-key'] ?? attrs.indexKey
  if (raw == null || raw === '')
    return ''
  return String(raw)
})

// Fast path: when mounted already settled (`final: true`) or with `fade: false`,
// render a single lightweight `<span class="text-node">` without allocating the
// streaming fade controller, extra spans, or DOM-sync watchers. If fade ever
// becomes active on an open stream, promote once to streaming mode and stay
// there so selection-safe text nodes are never unmounted on completion.
const EMPTY_SEGMENTS: ReturnType<typeof useStreamingTextFade>['segments']['value'] = []
const streamingMode = ref(fadeEnabled.value && !textFinal.value)
const settledTextEl = ref<HTMLElement | null>(null)
const settledAppendsEl = ref<HTMLElement | null>(null)
const streamedDeltaEls = ref<HTMLElement[]>([])
const finalSuffix = ref('')
let frozenSettledText = ''
let settledTextNode: Text | null = null
let pendingSelectedContent: string | null = null
let settleAfterSelection = false
let watchedSelectionDocument: Document | undefined
let syncWatchStop: (() => void) | undefined

const SETTLED_APPENDS_COALESCE_THRESHOLD = 4

// When mounted in streaming mode, bind directly to the fade controller's refs
// with zero wrapper computeds; when mounted already settled (`final: true`) or
// with `fade: false`, skip creating the controller altogether until needed.
const effectScope = getCurrentScope()
let fadeController: ReturnType<typeof useStreamingTextFade> | null = streamingMode.value
  ? useStreamingTextFade(props.node.content)
  : null

function ensureStreamingController() {
  if (!fadeController) {
    fadeController = effectScope
      ? (effectScope.run(() => useStreamingTextFade(props.node.content)) ?? useStreamingTextFade(props.node.content))
      : useStreamingTextFade(props.node.content)
  }
  if (!syncWatchStop)
    syncWatchStop = watch([fadeController.settledContent, settledTextEl, settledAppendsEl], syncSettledText, { immediate: true })
  return fadeController
}

const settledContent = fadeController
  ? fadeController.settledContent
  : computed(() => streamingMode.value ? ensureStreamingController().settledContent.value : props.node.content)
const segments = fadeController
  ? fadeController.segments
  : computed(() => streamingMode.value ? ensureStreamingController().segments.value : EMPTY_SEGMENTS)

function update(content: string, persistedContent?: string, enabled?: boolean) {
  ensureStreamingController().update(content, persistedContent, enabled)
}
function finish(id: number, defer?: boolean) {
  fadeController?.finish(id, defer)
}
function queueFinish(id: number, defer?: () => boolean) {
  fadeController?.queueFinish(id, defer)
}
function finishAll(defer?: boolean) {
  fadeController?.finishAll(defer)
}
function settleFinished() {
  fadeController?.settleFinished()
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
  if (textFinal.value)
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
    if (textFinal.value && tail?.nodeType === 3 && !selectionTouches(appendsEl))
      (tail as Text).appendData(delta)
    else
      appendsEl.appendChild(document.createTextNode(delta))
    frozenSettledText = text
    coalesceSettledAppends(appendsEl)
  }
}

// Sync settled text watcher is registered lazily in ensureStreamingController().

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

function finishSegment(id: number) {
  finish(id, deferSelectedFinish())
}

function applyStreamingUpdate(normalized: string) {
  const key = streamStateKey.value
  update(normalized, key ? inheritedTextStreamState?.get(key) : undefined, fadeEnabled.value && !textFinal.value)
  if (key)
    inheritedTextStreamState?.set(key, normalized)
}

watch(
  [() => props.node.content, streamStateKey, fadeEnabled, () => segments.value.length > 0 && textFinal.value],
  ([next]) => {
    if (!streamingMode.value) {
      if (fadeEnabled.value && !textFinal.value) {
        streamingMode.value = true
      }
      else {
        return
      }
    }
    const normalized = String(next ?? '')
    if (textFinal.value && scheduleFinalCleanup && segments.value.length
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
      const rendered = textFinal.value
        ? settledContent.value + segments.value.map(segment => segment.content).join('')
        : ''
      if (!textFinal.value || normalized.startsWith(rendered)) {
        pendingSelectedContent = normalized
        // Keep selected nodes untouched, but reveal the final suffix immediately.
        finalSuffix.value = textFinal.value ? normalized.slice(rendered.length) : ''
        watchSelectionRelease()
        return
      }
    }
    finalSuffix.value = ''
    pendingSelectedContent = null
    settleAfterSelection = false
    applyStreamingUpdate(normalized)
  },
  { immediate: true },
)

// Template-bound value: rendered by SSR and never changed on the client, so
// Vue never patches this text node after mount (patching would mutate it and
// collapse a selection). All client updates flow through syncSettledText.
const frozenTemplateContent = ref(settledContent.value)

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
  syncWatchStop?.()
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
      :class="textFinal || segment.finished ? 'text-node-stream-final' : 'text-node-stream-delta'"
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
