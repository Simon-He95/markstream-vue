<script setup lang="ts">
import { useLazyStreamingTextFade } from '../../composables/useStreamingTextFade'

const props = defineProps<{
  node: {
    type: 'inline_code'
    code: string
    raw: string
  }
}>()

function readCodeContent() {
  return String(props.node.code ?? '')
}

const {
  streamingMode,
  settledContent: settledCode,
  segments,
  isTextFinal,
  isFadeEnabled: isConfiguredFade,
  queueFinish,
} = useLazyStreamingTextFade(readCodeContent)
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
