<script setup lang="ts">
import { computed, getCurrentScope, inject, onScopeDispose, ref, useAttrs, watch } from 'vue'
import { useStreamingTextFade } from '../../composables/useStreamingTextFade'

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
const textFinal = computed(() => inheritedTextFinal?.value === true)
const scheduleFinalCleanup = inject<((work: () => void) => void) | undefined>('markstreamFinalCleanup', undefined)
let alive = true
onScopeDispose(() => {
  alive = false
})
const inheritedTextStreamState = inject<Map<string, string> | undefined>('markstreamTextStreamState', undefined)
const explicitFade = computed<boolean | undefined>(() => {
  const raw = attrs.fade
  if (raw === '' || raw === true || raw === 'true')
    return true
  if (raw === false || raw === 'false')
    return false
  return undefined
})
const configuredFade = computed(() => {
  if (typeof explicitFade.value === 'boolean')
    return explicitFade.value
  if (typeof inheritedFade?.value === 'boolean')
    return inheritedFade.value
  return true
})
const codeContent = computed(() => String(props.node.code ?? ''))
const streamStateKey = computed(() => {
  const raw = attrs['index-key'] ?? attrs.indexKey
  if (raw == null || raw === '')
    return ''
  return String(raw)
})

// Fast path: when mounted already settled (`final: true`) or with `fade: false`,
// skip allocating the streaming fade controller until streaming fade actually
// activates. When `configuredFade` is true, still render the inner `<span>` so
// cold `final: true` DOM matches streamed `outerHTML` 100%.
const effectScope = getCurrentScope()
const EMPTY_SEGMENTS: ReturnType<typeof useStreamingTextFade>['segments']['value'] = []
const streamingMode = ref(configuredFade.value && !textFinal.value)
let fadeController: ReturnType<typeof useStreamingTextFade> | null = streamingMode.value
  ? useStreamingTextFade(props.node.code)
  : null

function ensureStreamingController() {
  if (!fadeController) {
    fadeController = effectScope
      ? (effectScope.run(() => useStreamingTextFade(props.node.code)) ?? useStreamingTextFade(props.node.code))
      : useStreamingTextFade(props.node.code)
  }
  return fadeController
}

const settledCode = fadeController
  ? fadeController.settledContent
  : computed(() => streamingMode.value ? ensureStreamingController().settledContent.value : codeContent.value)
const segments = fadeController
  ? fadeController.segments
  : computed(() => streamingMode.value ? ensureStreamingController().segments.value : EMPTY_SEGMENTS)

function update(content: string, persistedContent?: string, enabled?: boolean) {
  ensureStreamingController().update(content, persistedContent, enabled)
}
function finish(id: number) {
  fadeController?.finish(id)
}
function queueFinish(id: number) {
  fadeController?.queueFinish(id)
}
function finishAll(defer?: boolean) {
  fadeController?.finishAll(defer)
}

watch(
  [
    () => props.node.code,
    streamStateKey,
    configuredFade,
    () => streamingMode.value ? (segments.value.length > 0 && textFinal.value) : !textFinal.value,
  ],
  ([next]) => {
    if (!streamingMode.value) {
      if (configuredFade.value && !textFinal.value) {
        streamingMode.value = true
      }
      else {
        return
      }
    }
    const normalized = String(next ?? '')
    if (textFinal.value && scheduleFinalCleanup && segments.value.length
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
    const key = streamStateKey.value
    update(normalized, key ? inheritedTextStreamState?.get(key) : undefined, configuredFade.value && !textFinal.value)
    if (key)
      inheritedTextStreamState?.set(key, normalized)
  },
  { immediate: true },
)
</script>

<template>
  <code
    class="inline-code"
  >
    <template v-if="!configuredFade">{{ codeContent }}</template>
    <template v-else-if="!streamingMode">
      <span v-if="codeContent">{{ codeContent }}</span>
    </template>
    <template v-else>
      <span v-if="settledCode">{{ settledCode }}</span>
      <span
        v-for="segment in segments"
        :key="segment.id"
        :class="segment.finished || textFinal ? 'inline-code-stream-final' : 'inline-code-stream-delta'"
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
