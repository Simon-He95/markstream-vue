import { createStreamingTextFade } from './streaming-text-fade'

export interface StreamingTextScope {
  readonly final: boolean
  scheduleCleanup: (work: () => void) => void
  setFinal: (value: boolean) => void
  subscribe: (listener: () => void) => () => void
}

export function createStreamingTextScope(scheduleCleanup: (work: () => void) => void, parent?: StreamingTextScope): StreamingTextScope {
  let final = false
  const listeners = new Set<() => void>()
  return {
    get final(): boolean { return final || parent?.final === true },
    scheduleCleanup: parent?.scheduleCleanup ?? scheduleCleanup,
    setFinal(value: boolean) {
      if (final === value)
        return
      final = value
      if (parent?.final)
        return
      for (const listener of [...listeners])
        listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      const unsubscribeParent = parent?.subscribe(() => {
        if (!final)
          listener()
      })
      return () => {
        listeners.delete(listener)
        unsubscribeParent?.()
      }
    },
  }
}

// The framework owns the host and its initial (SSR) text. This binding owns
// subsequent children, so settled Text nodes survive both appends and selection.
export function createStreamingTextDom(host: HTMLElement, initial: string, scope?: StreamingTextScope) {
  const document = host.ownerDocument
  const controller = createStreamingTextFade(initial)
  const deltas = new Map<number, HTMLSpanElement>()
  let initialNode = host.firstChild
  let settled = initial
  let tail: Text | undefined
  let suffix: Text | undefined
  let content = initial
  let enabled = true
  let pending: string | undefined
  let alive = true
  let watching = false
  let unsubscribe: (() => void) | undefined
  function selected(element: Node) {
    const selection = document.getSelection()
    if (!selection || selection.isCollapsed)
      return false
    for (let i = 0; i < selection.rangeCount; i++) {
      if (selection.getRangeAt(i).intersectsNode(element))
        return true
    }
    return false
  }
  function selectedDelta() {
    if (deltas.size === 0)
      return false
    const selection = document.getSelection()
    if (!selection || selection.isCollapsed)
      return false
    const rangeCount = selection.rangeCount
    for (const element of deltas.values()) {
      for (let i = 0; i < rangeCount; i++) {
        if (selection.getRangeAt(i).intersectsNode(element))
          return true
      }
    }
    return false
  }
  function watchSelection() {
    if (!watching)
      document.addEventListener('selectionchange', selectionChanged)
    watching = true
  }
  function selectionChanged() {
    if (selectedDelta())
      return
    document.removeEventListener('selectionchange', selectionChanged)
    watching = false
    suffix?.remove()
    suffix = undefined
    if (pending !== undefined) {
      controller.update(pending, undefined, enabled && !scope?.final)
      pending = undefined
    }
    controller.settleFinished()
    publish()
  }
  function publish() {
    const state = controller.getSnapshot()
    if (state.settledContent !== settled) {
      if (state.settledContent.length < settled.length || !state.settledContent.startsWith(settled)) {
        if (!initialNode) {
          initialNode = document.createTextNode('')
          host.insertBefore(initialNode, host.firstChild)
        }
        initialNode.textContent = state.settledContent
        for (const child of Array.from(host.childNodes)) {
          if (child !== initialNode)
            child.remove()
        }
        deltas.clear()
        tail = undefined
      }
      else {
        const append = state.settledContent.slice(settled.length)
        if (tail && !selected(tail)) {
          tail.appendData(append)
        }
        else {
          tail = document.createTextNode(append)
          host.insertBefore(tail, deltas.values().next().value ?? suffix ?? null)
        }
      }
      settled = state.settledContent
    }
    const segments = state.segments
    if (deltas.size > 0) {
      if (segments.length === 0) {
        for (const element of deltas.values())
          element.remove()
        deltas.clear()
      }
      else {
        // Segment IDs and Map insertion order are both strictly increasing, so
        // a two-pointer scan removes settled deltas with zero Set allocations.
        let segIdx = 0
        for (const [id, element] of deltas) {
          while (segIdx < segments.length && segments[segIdx]!.id < id)
            segIdx++
          if (segIdx >= segments.length || segments[segIdx]!.id !== id) {
            element.remove()
            deltas.delete(id)
          }
        }
      }
    }
    for (const segment of segments) {
      let element = deltas.get(segment.id)
      if (!element) {
        element = document.createElement('span')
        deltas.set(segment.id, element)
        element.addEventListener('animationend', () => {
          if (!alive)
            return
          const preserve = selectedDelta()
          controller.finish(segment.id, preserve)
          if (preserve)
            watchSelection()
          publish()
        })
        host.insertBefore(element, suffix ?? null)
      }
      if (element.textContent !== segment.content)
        element.textContent = segment.content
      element.className = segment.finished || scope?.final ? 'text-node-stream-final' : 'text-node-stream-delta'
    }
    if (state.segments.length && scope && !unsubscribe) {
      unsubscribe = scope.subscribe(finalChanged)
    }
    else if (!state.segments.length && unsubscribe) {
      unsubscribe()
      unsubscribe = undefined
    }
  }
  function finalChanged() {
    if (!scope?.final)
      return
    controller.finishAll(true)
    publish()
    if (pending !== undefined) {
      suffix?.remove()
      const rendered = settled + [...deltas.values()].map(element => element.textContent).join('')
      suffix = document.createTextNode(pending.slice(rendered.length))
      host.appendChild(suffix)
    }
    scope.scheduleCleanup(() => {
      if (!alive)
        return
      if (selectedDelta()) {
        watchSelection()
        return
      }
      controller.settleFinished()
      publish()
    })
  }
  return {
    update(value: string, fade: boolean, persisted?: string) {
      content = value
      enabled = fade && document.visibilityState !== 'hidden'
      if (selectedDelta() && value.startsWith(settled + [...deltas.values()].map(element => element.textContent).join(''))) {
        pending = value
        if (scope?.final) {
          controller.finishAll(true)
          publish()
          const rendered = settled + [...deltas.values()].map(element => element.textContent).join('')
          const append = value.slice(rendered.length)
          if (!suffix) {
            suffix = document.createTextNode(append)
            host.appendChild(suffix)
          }
          else {
            suffix.data = append
          }
        }
        watchSelection()
        return
      }
      pending = undefined
      suffix?.remove()
      suffix = undefined
      controller.update(content, persisted, enabled && !scope?.final)
      publish()
    },
    resume() {
      alive = true
      publish()
      if (pending !== undefined)
        watchSelection()
    },
    dispose() {
      alive = false
      unsubscribe?.()
      unsubscribe = undefined
      watching = false
      document.removeEventListener('selectionchange', selectionChanged)
    },
  }
}
