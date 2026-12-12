// O(1) per-microtask document selection tracker.
//
// Avoids calling `document.getSelection()` on every streaming `TextNode` delta
// (hundreds of times per frame) while preserving exact synchronous semantics
// after programmatic `window.getSelection().addRange(range)` (where the browser
// fires `selectionchange` asynchronously).

let trackedDocument: Document | null = null
let cachedGetSelection: Document['getSelection'] | null = null
let cachedSelection: Selection | null = null
let memoValid = false
let memoResetScheduled = false
let memoHasRange = false
let memoHasActiveSelection = false

function handleDocumentSelectionChange() {
  memoValid = false
}

function resetSelectionMemo() {
  memoValid = false
  memoResetScheduled = false
}

function scheduleMicrotaskReset() {
  if (typeof queueMicrotask === 'function')
    queueMicrotask(resetSelectionMemo)
  else
    Promise.resolve().then(resetSelectionMemo)
}

function ensureTrackedDocument(): Document | null {
  if (typeof document === 'undefined')
    return null

  const doc = document
  if (trackedDocument !== doc) {
    if (trackedDocument)
      trackedDocument.removeEventListener('selectionchange', handleDocumentSelectionChange)
    trackedDocument = doc
    cachedGetSelection = null
    cachedSelection = null
    memoValid = false
    doc.addEventListener('selectionchange', handleDocumentSelectionChange, { passive: true })
  }
  return doc
}

export function getCachedSelection(): Selection | null {
  const doc = ensureTrackedDocument()
  if (!doc)
    return null

  const getSelectionFn = doc.getSelection
  if (typeof getSelectionFn !== 'function')
    return null

  if (!cachedSelection || cachedGetSelection !== getSelectionFn) {
    cachedGetSelection = getSelectionFn
    cachedSelection = doc.getSelection()
  }

  return cachedSelection
}

function ensureSelectionMemo() {
  if (memoValid)
    return

  const selection = getCachedSelection()
  if (!selection || selection.rangeCount === 0) {
    memoHasRange = false
    memoHasActiveSelection = false
  }
  else {
    memoHasRange = true
    memoHasActiveSelection = !selection.isCollapsed
  }

  memoValid = true
  if (!memoResetScheduled) {
    memoResetScheduled = true
    scheduleMicrotaskReset()
  }
}

export function hasActiveSelection(): boolean {
  ensureSelectionMemo()
  return memoHasActiveSelection
}

export function hasSelectionRange(): boolean {
  ensureSelectionMemo()
  return memoHasRange
}

export function invalidateSelectionState() {
  memoValid = false
}

export function resetSelectionStateForTest() {
  trackedDocument?.removeEventListener('selectionchange', handleDocumentSelectionChange)
  trackedDocument = cachedGetSelection = cachedSelection = null
  memoValid = memoResetScheduled = memoHasRange = memoHasActiveSelection = false
}
