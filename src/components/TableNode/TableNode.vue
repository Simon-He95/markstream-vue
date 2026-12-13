<script setup lang="ts">
import type { SimpleInlineNode } from 'markstream-core'
import { getPlainTextContent, resolveSimpleInlineChildren } from 'markstream-core'
import { computed, inject, onBeforeUnmount, provide, ref, watch } from 'vue'
import { useCustomNodeComponents } from '../../utils/nodeComponents'
import NodeRenderer from '../NodeRenderer'
import SimpleInlineRenderer from '../SimpleInlineRenderer'

type TableCellChildNode = SimpleInlineNode & {
  raw: string
}

interface TableCellNode {
  type: 'table_cell'
  header: boolean
  children: TableCellChildNode[]
  raw: string
  align?: 'left' | 'right' | 'center'
}

interface TableRowNode {
  type: 'table_row'
  cells: TableCellNode[]
  raw: string
}

interface TableNode {
  type: 'table'
  header: TableRowNode
  rows: TableRowNode[]
  raw: string
  loading: boolean
}

const props = defineProps<{
  node: TableNode
  indexKey: string | number
  isDark?: boolean
  typewriter?: boolean
  fade?: boolean
  customId?: string
  showTooltips?: boolean
}>()

const emit = defineEmits(['copy'])

function handleCopy(text: string) {
  emit('copy', text)
}

interface SimpleCellInfo {
  simpleChildren: readonly SimpleInlineNode[] | null
  plainText: string | null
}

interface ResolvedTableCell {
  cell: TableCellNode
  alignClass: 'text-right' | 'text-center' | 'text-left'
  info: SimpleCellInfo
}

const isLoading = computed(() => props.node.loading ?? false)
const bodyRows = computed(() => props.node.rows ?? [])
const tableRef = ref<HTMLTableElement | null>(null)
const columnWidths = ref<number[]>([])

const MIN_COLUMN_WIDTH = 48

let resizeState: {
  index: number
  startX: number
  startWidth: number
  nextStartWidth: number
  widths: number[]
} | null = null

const columnCount = computed(() => props.node.header.cells.length)
const hasColumnWidths = computed(() =>
  columnWidths.value.some(width => Number.isFinite(width) && width > 0),
)
const columnStyles = computed(() =>
  hasColumnWidths.value
    ? columnWidths.value.map(width => width > 0 ? { width: `${width}px` } : undefined)
    : [],
)

provide('markstreamShowTooltips', computed(() => props.showTooltips))
provide('markstreamFade', computed(() => props.fade))

const customComponents = useCustomNodeComponents(() => props.customId)
const canCacheTable = inject<((node: TableNode) => boolean) | undefined>('markstreamCanCacheTable', undefined)
// Only renderer-owned parser snapshots guarantee that an unchanged row reference has unchanged cells.
const cacheParsedRows = computed(() => canCacheTable?.(props.node) === true)
const hasTextOverride = computed(() =>
  Boolean((customComponents.value as any).text),
)
const hasParagraphOverride = computed(() =>
  Boolean((customComponents.value as any).paragraph),
)
function canRenderPlainTextCell() {
  return props.fade === false && !hasTextOverride.value
}

const simpleCellCache = new WeakMap<TableCellNode, {
  children: TableCellNode['children']
  textFastPath: boolean
  paragraphFastPath: boolean
  info: SimpleCellInfo
}>()

function getSimpleCellInfo(cell: TableCellNode, textFastPath: boolean, paragraphFastPath: boolean, cacheable: boolean): SimpleCellInfo {
  const children = cell.children
  const cached = cacheable ? simpleCellCache.get(cell) : undefined
  if (
    cached?.children === children
    && cached.textFastPath === textFastPath
    && cached.paragraphFastPath === paragraphFastPath
  ) {
    return cached.info
  }

  const simpleChildren = resolveSimpleInlineChildren(children as any, paragraphFastPath, true)

  const info: SimpleCellInfo = {
    simpleChildren,
    plainText: simpleChildren && textFastPath
      ? getPlainTextContent(simpleChildren)
      : null,
  }

  if (cacheable)
    simpleCellCache.set(cell, { children, textFastPath, paragraphFastPath, info })
  return info
}

const resolvedRowCellsCache = new WeakMap<TableRowNode, {
  cells: TableRowNode['cells']
  textFastPath: boolean
  paragraphFastPath: boolean
  entries: ResolvedTableCell[]
}>()

function getRowCellEntries(row: TableRowNode): ResolvedTableCell[] {
  const textFastPath = canRenderPlainTextCell()
  const paragraphFastPath = !hasParagraphOverride.value
  const cells = row.cells
  const cacheable = cacheParsedRows.value
  const cached = cacheable ? resolvedRowCellsCache.get(row) : undefined
  if (
    cached
    && cached.cells === cells
    && cached.textFastPath === textFastPath
    && cached.paragraphFastPath === paragraphFastPath
  ) {
    return cached.entries
  }

  const entries: ResolvedTableCell[] = []
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!
    entries.push({
      cell,
      alignClass: cell.align === 'right'
        ? 'text-right'
        : cell.align === 'center'
          ? 'text-center'
          : 'text-left',
      info: getSimpleCellInfo(cell, textFastPath, paragraphFastPath, cacheable),
    })
  }
  if (cacheable)
    resolvedRowCellsCache.set(row, { cells, textFastPath, paragraphFastPath, entries })
  return entries
}

const headerCellEntries = computed(() => getRowCellEntries(props.node.header))

function measureHeaderWidths() {
  const cells = tableRef.value?.querySelectorAll('thead th')
  return Array.from(cells ?? [], cell => Math.round(cell.getBoundingClientRect().width))
}

function onColumnResizeMove(event: PointerEvent) {
  if (!resizeState)
    return

  event.preventDefault()

  const pairWidth = resizeState.startWidth + resizeState.nextStartWidth
  const minWidth = Math.min(MIN_COLUMN_WIDTH, Math.floor(pairWidth / 2))
  const width = Math.max(
    minWidth,
    Math.min(pairWidth - minWidth, Math.round(resizeState.startWidth + event.clientX - resizeState.startX)),
  )
  const nextWidths = [...resizeState.widths]
  nextWidths[resizeState.index] = width
  nextWidths[resizeState.index + 1] = pairWidth - width
  columnWidths.value = nextWidths
}

function stopColumnResize() {
  if (!resizeState)
    return

  window.removeEventListener('pointermove', onColumnResizeMove)
  window.removeEventListener('pointerup', stopColumnResize)
  window.removeEventListener('pointercancel', stopColumnResize)
  resizeState = null
}

function startColumnResize(index: number, event: PointerEvent) {
  if (event.button !== 0)
    return

  const widths = measureHeaderWidths()
  const startWidth = widths[index]
  const nextStartWidth = widths[index + 1]
  if (!startWidth || !nextStartWidth)
    return

  event.preventDefault()

  resizeState = {
    index,
    startX: event.clientX,
    startWidth,
    nextStartWidth,
    widths,
  }
  columnWidths.value = widths

  window.addEventListener('pointermove', onColumnResizeMove)
  window.addEventListener('pointerup', stopColumnResize)
  window.addEventListener('pointercancel', stopColumnResize)
}

watch(
  columnCount,
  () => {
    stopColumnResize()
    columnWidths.value = []
  },
)

onBeforeUnmount(stopColumnResize)
</script>

<template>
  <div class="table-node-wrapper">
    <table
      ref="tableRef"
      class="table-node"
      :class="{ 'table-node--loading': isLoading }"
      :aria-busy="isLoading"
    >
      <colgroup v-if="hasColumnWidths">
        <col
          v-for="(_, index) in node.header.cells"
          :key="index"
          :style="columnStyles[index]"
        >
      </colgroup>
      <thead>
        <tr>
          <th
            v-for="(entry, index) in headerCellEntries"
            :key="index"
            dir="auto"
            :class="entry.alignClass"
          >
            <span
              v-if="entry.info.plainText !== null"
              class="text-node"
              :custom-id="props.customId"
            >{{ entry.info.plainText }}</span>
            <SimpleInlineRenderer
              v-else-if="entry.info.simpleChildren"
              :nodes="entry.info.simpleChildren as any"
              :custom-id="props.customId"
              :index-key="`table-th-${props.indexKey}-${index}`"
            />
            <NodeRenderer
              v-else
              :nodes="entry.cell.children"
              :index-key="`table-th-${props.indexKey}`"
              :custom-id="props.customId"
              :typewriter="props.typewriter"
              :fade="props.fade"
              :show-tooltips="props.showTooltips"
              @copy="handleCopy"
            />
            <button
              v-if="index < headerCellEntries.length - 1"
              type="button"
              class="table-node__resize-handle"
              :aria-label="`Resize columns ${index + 1} and ${index + 2}`"
              @pointerdown="startColumnResize(index, $event)"
            />
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="(row, rowIndex) in bodyRows"
          :key="rowIndex"
          v-memo="[
            cacheParsedRows ? row : [],
            row.cells,
            row.raw,
            props.indexKey,
            props.customId,
            props.typewriter,
            props.fade,
            props.showTooltips,
            hasTextOverride,
            hasParagraphOverride,
          ]"
        >
          <td
            v-for="(entry, cellIndex) in getRowCellEntries(row)"
            :key="cellIndex"
            :class="entry.alignClass"
            dir="auto"
          >
            <span
              v-if="entry.info.plainText !== null"
              class="text-node"
              :custom-id="props.customId"
            >{{ entry.info.plainText }}</span>
            <SimpleInlineRenderer
              v-else-if="entry.info.simpleChildren"
              :nodes="entry.info.simpleChildren as any"
              :custom-id="props.customId"
              :index-key="`table-td-${props.indexKey}-${rowIndex}-${cellIndex}`"
            />
            <NodeRenderer
              v-else
              :nodes="entry.cell.children"
              :index-key="`table-td-${props.indexKey}`"
              :custom-id="props.customId"
              :typewriter="props.typewriter"
              :fade="props.fade"
              :show-tooltips="props.showTooltips"
              @copy="handleCopy"
            />
          </td>
        </tr>
      </tbody>
    </table>
    <transition name="table-node-fade">
      <div v-if="isLoading" class="table-node__loading" role="status" aria-live="polite">
        <slot name="loading" :is-loading="isLoading">
          <span class="table-node__spinner animate-spin" aria-hidden="true" />
          <span class="sr-only">Loading</span>
        </slot>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.table-node-wrapper {
  position: relative;
  max-width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-x: contain;
  overscroll-behavior-y: auto;
  scrollbar-gutter: stable;
}

.table-node {
  width: 100%;
  table-layout: fixed;
  border-collapse: separate;
  border-spacing: 0;
  margin: var(--ms-flow-table-y) 0;
  font-size: inherit;
  border: 1px solid var(--table-border);
  border-radius: var(--ms-radius);
  overflow: hidden;
  box-shadow: var(--ms-shadow-subtle);
}

/* ── Full grid borders (inner only, outer handled by table border) ── */
.table-node :deep(th),
.table-node :deep(td) {
  border-bottom: 1px solid var(--table-border);
  border-right: 1px solid var(--table-border);
  padding: var(--ms-flow-table-cell);
  white-space: normal;
  overflow-wrap: break-word;
  word-break: normal;
}

/* Remove right border on last cell */
.table-node :deep(th:last-child),
.table-node :deep(td:last-child) {
  border-right: none;
}

/* Remove bottom border on last row */
.table-node :deep(tbody tr:last-child td) {
  border-bottom: none;
}

/* ── Header ── */
.table-node :deep(thead th) {
  position: relative;
  font-weight: 600;
  background-color: var(--table-header-bg);
  border-bottom-width: 2px;
}

.table-node__resize-handle {
  position: absolute;
  top: 0;
  right: -4px;
  bottom: 0;
  z-index: 1;
  width: 8px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: col-resize;
  touch-action: none;
}

.table-node__resize-handle::after {
  content: '';
  position: absolute;
  top: 0.35em;
  bottom: 0.35em;
  left: 50%;
  width: 2px;
  border-radius: 9999px;
  background: color-mix(in srgb, var(--table-border) 45%, hsl(var(--ms-foreground)));
  opacity: 0;
  transform: translateX(-50%);
  transition: opacity var(--ms-duration-fast) var(--ms-ease-standard);
}

.table-node__resize-handle:hover::after,
.table-node__resize-handle:focus-visible::after {
  opacity: 1;
}

/* ── Zebra striping (very subtle) ── */
.table-node :deep(tbody tr:nth-child(even)) {
  background-color: hsl(var(--ms-muted) / 0.35);
}

/* ── Row hover ── */
.table-node :deep(tbody tr):hover {
  background-color: var(--code-action-hover-bg);
}

/* ── Loading ── */
.table-node--loading tbody td {
  position: relative;
  overflow: hidden;
}

.table-node--loading tbody td > * {
  visibility: hidden;
}

.table-node--loading tbody td::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: calc(var(--ms-radius) * 0.5);
  background: var(--loading-shimmer);
}

.table-node__loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

.table-node__spinner {
  width: 2.5rem;
  height: 2.5rem;
  border-radius: 9999px;
  border: 2px solid color-mix(in srgb, var(--loading-spinner) 25%, transparent);
  border-top-color: color-mix(in srgb, var(--loading-spinner) 80%, transparent);
  will-change: transform;
}

.table-node-fade-enter-active,
.table-node-fade-leave-active {
  transition: opacity var(--ms-duration-standard) var(--ms-ease-standard);
}

.table-node-fade-enter-from,
.table-node-fade-leave-to {
  opacity: 0;
}

/* ── Table inside NodeRenderer ── */
:deep(.table-node .markdown-renderer) {
  display: contents;
  content-visibility: visible;
  contain: content;
  contain-intrinsic-size: 0px 0px;
}

:deep(.table-node .markdown-renderer .node-slot),
:deep(.table-node .markdown-renderer .node-content),
:deep(.table-node .markdown-renderer .node-space) {
  display: contents;
}

:deep(.table-node .text-node),
:deep(.table-node code) {
  white-space: inherit;
  overflow-wrap: inherit;
  word-break: inherit;
  max-width: none;
}

/* A formula can scroll without redistributing fixed columns or changing the loading indicator's layout. */
.table-node :deep(.math-inline-wrapper),
.table-node :deep(.math-inline-wrapper > .math-inline) {
  max-inline-size: 100%;
}

.table-node :deep(.math-inline-wrapper > .math-inline) {
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  scrollbar-width: thin;
}

.hr + .table-node-wrapper {
  margin-top: 0;
}

.hr + .table-node-wrapper .table-node {
  margin-top: 0;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
