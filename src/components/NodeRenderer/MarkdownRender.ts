import type { App, VNode } from 'vue'
import type { MarkstreamRendererHandle } from '../../types/node-renderer-props'
import {
  defineComponent,
  getCurrentInstance,
  h,
  inject,
  onBeforeUnmount,
  onScopeDispose,
  provide,
  ref,
} from 'vue'
import { isTypewriterEnabled } from '../../utils/typewriter'
import NodeRenderer from './index'

export interface ExternalFrameCoalesceBridge {
  isActive: () => boolean
  takeCoalescedCount: () => number
}

const hasOwn = Object.prototype.hasOwnProperty

function isTestEnvironment() {
  if (typeof globalThis === 'undefined')
    return false

  const nodeProc = Reflect.get(globalThis, 'process') as {
    env?: {
      NODE_ENV?: string
      VITEST?: string
    }
  } | undefined

  return nodeProc?.env?.NODE_ENV === 'test' || Boolean(nodeProc?.env?.VITEST)
}

function scheduleAnimationFrame(callback: FrameRequestCallback): number | null {
  if (typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function')
    return globalThis.requestAnimationFrame(callback)
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
    return window.requestAnimationFrame(callback)
  return null
}

function cancelScheduledAnimationFrame(id: number) {
  if (typeof globalThis !== 'undefined' && typeof globalThis.cancelAnimationFrame === 'function')
    globalThis.cancelAnimationFrame(id)
  else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function')
    window.cancelAnimationFrame(id)
}

function readAttr(attrs: Record<string, unknown>, camel: string, kebab?: string): unknown {
  if (hasOwn.call(attrs, camel))
    return attrs[camel]
  if (kebab && hasOwn.call(attrs, kebab))
    return attrs[kebab]
  return undefined
}

function isBooleanAttrTrue(value: unknown): boolean {
  return value === true || value === '' || value === 'true'
}

function shouldBypassCoalescing(
  attrs: Record<string, unknown>,
  nextContent: string | undefined,
  inheritedSmoothStreaming: { value?: boolean } | undefined,
): boolean {
  if (typeof window === 'undefined')
    return true

  const nodes = readAttr(attrs, 'nodes')
  if (Array.isArray(nodes) && nodes.length > 0)
    return true

  if (isBooleanAttrTrue(readAttr(attrs, 'renderAsFragment', 'render-as-fragment')))
    return true

  if (isBooleanAttrTrue(readAttr(attrs, 'final')))
    return true

  const parseOptions = readAttr(attrs, 'parseOptions', 'parse-options') as { final?: unknown } | undefined
  if (parseOptions && parseOptions.final === true)
    return true

  if (!nextContent)
    return true

  const smooth = readAttr(attrs, 'smoothStreaming', 'smooth-streaming')
  if (smooth === true || smooth === '')
    return true

  if (smooth !== false && smooth !== 'false' && !inheritedSmoothStreaming?.value) {
    if (isTypewriterEnabled(readAttr(attrs, 'typewriter')))
      return true

    const mode = readAttr(attrs, 'mode')
    if (mode === 'chat' || mode === 'minimal')
      return true

    const maxLiveNodesRaw = readAttr(attrs, 'maxLiveNodes', 'max-live-nodes')
    if (maxLiveNodesRaw != null) {
      const maxLiveNodes = Number(maxLiveNodesRaw)
      if (Number.isFinite(maxLiveNodes) && maxLiveNodes <= 0)
        return true
    }
  }

  return false
}

function hasRenderableSlots(slots: Record<string, unknown>): boolean {
  for (const key in slots) {
    if (hasOwn.call(slots, key) && typeof slots[key] === 'function')
      return true
  }
  return false
}

function sameAttrsSnapshot(
  attrs: Record<string, unknown>,
  snapshot: Record<string, unknown> | null,
  snapshotKeyCount: number,
): boolean {
  if (!snapshot)
    return false

  let currentCount = 0
  for (const key in attrs) {
    if (!hasOwn.call(attrs, key))
      continue
    currentCount += 1
    if (!hasOwn.call(snapshot, key) || !Object.is(attrs[key], snapshot[key]))
      return false
  }
  return currentCount === snapshotKeyCount
}

const MarkdownRenderShell = defineComponent({
  name: 'MarkdownRender',
  inheritAttrs: false,
  props: ['content'] as unknown as { content: { type: StringConstructor, required: false } },
  setup(props, { attrs, slots, expose }) {
    const instance = getCurrentInstance()
    const inheritedSmoothStreaming = inject<{ value?: boolean } | undefined>('markstreamSmoothStreaming', undefined)
    const forcedShellCoalescing = inject<boolean | undefined>('markstreamForceShellCoalescing', undefined)
    const shellCoalescingEnabled = forcedShellCoalescing !== undefined
      ? forcedShellCoalescing
      : (typeof window !== 'undefined' && !isTestEnvironment())

    const innerRef = ref<MarkstreamRendererHandle | null>(null)
    const shellFlushTrigger = ref(0)
    const preCommitReadHooks = new Set<() => void>()

    let coalescedContent: string | undefined = props.content
    let shellRafId: number | null = null
    let hasPendingContent = false
    let pendingContent: string | undefined
    let externalCoalescedCount = 0

    let lastVNode: VNode | null = null
    let lastRenderedContent: string | undefined
    let lastRenderedHasContentProp = false
    let lastAttrsSnapshot: Record<string, unknown> | null = null
    let lastAttrsKeyCount = 0

    const externalCoalesceBridge: ExternalFrameCoalesceBridge = {
      isActive: () => shellCoalescingEnabled,
      takeCoalescedCount: () => {
        const count = externalCoalescedCount
        externalCoalescedCount = 0
        return count
      },
    }

    provide('markstreamExternalFrameCoalesced', externalCoalesceBridge)
    provide('markstreamPreCommitReadHooks', preCommitReadHooks)

    function clearShellFrame() {
      if (shellRafId !== null) {
        cancelScheduledAnimationFrame(shellRafId)
        shellRafId = null
      }
      hasPendingContent = false
    }

    function armShellFrame() {
      if (shellRafId !== null)
        return
      const id = scheduleAnimationFrame(onShellFrame)
      if (id !== null)
        shellRafId = id
    }

    function onShellFrame() {
      shellRafId = null
      if (!hasPendingContent)
        return
      hasPendingContent = false
      // Read-Before-Write: run registered pre-commit layout readers while the
      // previous frame's layout is clean, before committing the new content.
      for (const hook of preCommitReadHooks)
        hook()
      const next = pendingContent
      pendingContent = undefined
      if (coalescedContent !== next) {
        coalescedContent = next
        shellFlushTrigger.value += 1
      }
      if (coalescedContent)
        armShellFrame()
    }

    function flushPendingForHandle() {
      if (!hasPendingContent)
        return
      clearShellFrame()
      const next = pendingContent
      pendingContent = undefined
      if (coalescedContent !== next) {
        coalescedContent = next
        shellFlushTrigger.value += 1
      }
    }

    function cleanup() {
      clearShellFrame()
      pendingContent = undefined
      preCommitReadHooks.clear()
      lastVNode = null
      lastAttrsSnapshot = null
      lastAttrsKeyCount = 0
    }

    onBeforeUnmount(cleanup)
    onScopeDispose(cleanup)

    expose<MarkstreamRendererHandle>({
      getVirtualMetrics: () => innerRef.value!.getVirtualMetrics(),
      captureVirtualState: options => innerRef.value?.captureVirtualState(options) ?? null,
      restoreVirtualState: (state, options) => innerRef.value?.restoreVirtualState(state, options),
      forceMeasure: (reason) => {
        flushPendingForHandle()
        return innerRef.value!.forceMeasure(reason)
      },
      settle: (options) => {
        flushPendingForHandle()
        return innerRef.value!.settle(options)
      },
      scrollToNode: (index, align) => innerRef.value?.scrollToNode(index, align),
    })

    return () => {
      // Subscribe to rAF shell flushes without making `coalescedContent` a ref
      // that mutates inside render.
      void shellFlushTrigger.value

      const nextContent = props.content as string | undefined
      const rawProps = instance?.vnode.props as Record<string, unknown> | null | undefined
      const hasContentProp = nextContent !== undefined
        || (rawProps != null && hasOwn.call(rawProps, 'content'))

      if (!shellCoalescingEnabled || shouldBypassCoalescing(attrs, nextContent, inheritedSmoothStreaming)) {
        clearShellFrame()
        coalescedContent = nextContent
        pendingContent = undefined
      }
      else if (nextContent !== coalescedContent) {
        const current = coalescedContent
        if (
          shellRafId !== null
          && typeof current === 'string'
          && current.length > 0
          && typeof nextContent === 'string'
          && nextContent.length > current.length
        ) {
          if (!hasPendingContent || pendingContent !== nextContent)
            externalCoalescedCount += 1
          hasPendingContent = true
          pendingContent = nextContent
        }
        else {
          clearShellFrame()
          coalescedContent = nextContent
          pendingContent = undefined
          armShellFrame()
        }
      }
      else {
        hasPendingContent = false
        pendingContent = undefined
      }

      const currentContent = coalescedContent
      const hasSlots = hasRenderableSlots(slots as Record<string, unknown>)

      if (
        lastVNode !== null
        && currentContent === lastRenderedContent
        && hasContentProp === lastRenderedHasContentProp
        && !hasSlots
        && sameAttrsSnapshot(attrs, lastAttrsSnapshot, lastAttrsKeyCount)
      ) {
        return lastVNode
      }

      const childProps: Record<string, unknown> = {
        ...attrs,
        ref: innerRef,
      }
      if (hasContentProp)
        childProps.content = currentContent

      // Vue 3 mutates `ctx.attrs` in place across renders; snapshot a plain
      // shallow copy whenever `lastVNode` is rebuilt so future attr changes
      // (such as `:final="true"` or `:is-dark`) are always detected.
      const snapshot: Record<string, unknown> = {}
      let keyCount = 0
      for (const key in attrs) {
        if (hasOwn.call(attrs, key)) {
          snapshot[key] = attrs[key]
          keyCount += 1
        }
      }

      lastRenderedContent = currentContent
      lastRenderedHasContentProp = hasContentProp
      lastAttrsSnapshot = snapshot
      lastAttrsKeyCount = keyCount
      lastVNode = h(NodeRenderer, childProps, hasSlots ? slots : undefined)
      return lastVNode
    }
  },
})

type InstallableComponent<T> = T & {
  install?: (app: App) => void
  __name?: string
  name?: string
}

const _MarkdownRender = MarkdownRenderShell as unknown as InstallableComponent<typeof NodeRenderer>

_MarkdownRender.install = (app: App) => {
  const names = new Set(
    [
      'MarkdownRender',
      'NodeRenderer',
      _MarkdownRender.__name,
      _MarkdownRender.name,
    ].filter((name): name is string => Boolean(name)),
  )

  for (const name of names)
    app.component(name, _MarkdownRender)
}

export default _MarkdownRender
