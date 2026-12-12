<script setup lang="ts">
import { shallowRef, watch } from 'vue'
import { useLazyStreamingTextFade } from '../../composables/useStreamingTextFade'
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

const SETTLED_APPENDS_COALESCE_THRESHOLD = 4

const settledTextEl = shallowRef<HTMLElement | null>(null)
const settledAppendsEl = shallowRef<HTMLElement | null>(null)
const streamedDeltaEls = shallowRef<HTMLElement[]>([])
const finalSuffix = shallowRef('')

let frozenSettledText = ''
let settledTextNode: Text | null = null
let pendingSelectedContent: string | null = null
let settleAfterSelection = false
let watchedSelectionDocument: Document | undefined
let syncWatchStop: (() => void) | undefined

function selectionTouches(element: Element) {
  if (!hasSelectionRange())
    return false
  const selection = getCachedSelection()
  if (!selection)
    return false
  const { anchorNode, focusNode } = selection
  return (anchorNode != null && element.contains(anchorNode))
    || (focusNode != null && element.contains(focusNode))
}

function coalesceSettledAppends(appendsEl: HTMLElement, final: boolean) {
  // Keep final-drain chunks immutable so layout can retain the shaped prefix.
  if (final)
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

function syncSettledText(rawText: string, final: boolean) {
  const el = settledTextEl.value
  if (!el)
    return
  const text = String(rawText ?? '')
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
    if (final && tail?.nodeType === 3 && !selectionTouches(appendsEl))
      (tail as Text).appendData(delta)
    else
      appendsEl.appendChild(document.createTextNode(delta))
    frozenSettledText = text
    coalesceSettledAppends(appendsEl, final)
  }
}

function selectionIntersectsDelta() {
  if (!streamedDeltaEls.value.length || !hasActiveSelection())
    return false
  const selection = getCachedSelection()
  if (!selection)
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

let frozenTemplateContent = ''

const {
  streamingMode,
  settledContent,
  segments,
  isTextFinal,
  applyStreamingUpdate,
  queueFinish: queueFadeFinish,
  settleFinished,
} = useLazyStreamingTextFade(
  () => String(props.node.content ?? ''),
  {
    onControllerInit(settledRef, getTextFinal) {
      // Adopt the existing mounted `settledTextEl.firstChild` BEFORE any mutation
      // update runs so selection anchored in initial settled text is preserved.
      if (!syncWatchStop) {
        syncWatchStop = watch(
          [settledRef, settledTextEl, settledAppendsEl],
          () => syncSettledText(settledRef.value, getTextFinal()),
          { immediate: true },
        )
      }
    },
    onBeforePromote(content) {
      frozenTemplateContent = content
    },
    onBeforeUpdate(normalized, final) {
      if (selectionIntersectsDelta()) {
        const rendered = final
          ? settledContent.value + segments.value.map(segment => segment.content).join('')
          : ''
        if (!final || normalized.startsWith(rendered)) {
          pendingSelectedContent = normalized
          // Keep selected nodes untouched, but reveal the final suffix immediately.
          finalSuffix.value = final ? normalized.slice(rendered.length) : ''
          watchSelectionRelease()
          return true
        }
      }
      finalSuffix.value = ''
      pendingSelectedContent = null
      settleAfterSelection = false
      return false
    },
    onFinishSegment(id, finishFn) {
      finishFn(id, deferSelectedFinish())
    },
    onDispose() {
      syncWatchStop?.()
      stopWatchingSelectionRelease()
    },
  },
)

frozenTemplateContent = settledContent.value

function queueFinish(id: number) {
  queueFadeFinish(id, deferSelectedFinish)
}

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
      @animationend="queueFinish(segment.id)"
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
