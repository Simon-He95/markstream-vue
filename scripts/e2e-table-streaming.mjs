import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const repo = fileURLToPath(new URL('..', import.meta.url))
const issueRows = [
  String.raw`| A | \(\mathrm{R-CH=CH_2}\) | 缩酮保护羰基 |`,
  String.raw`| B | \(\mathrm{R-CH_2CH_2Br}\) | 硼氢化氧化、溴代 |`,
  String.raw`| C | \(\mathrm{R-CH_2CH_2CH(OMgBr)CH_3}\) | 格氏反应 |`,
  String.raw`| E | \(\mathrm{o-HOOCC_6H_4CH_2COOH}\) | 臭氧氧化裂解 |`,
  String.raw`| H | \(\mathrm{(CH_3)_3CCH_2CH(OH)CH_3}\) | 硼氢化氧化 |`,
  '| I | (3Z)-1,3-戊二烯 | 炔烃选择性还原 |',
]
const header = '| 空格 | 参考答案 | 考查知识点 |\n|---|---|---|\n'

const server = await createServer({
  configFile: false,
  root: path.join(repo, 'test/browser/table-streaming'),
  logLevel: 'error',
  plugins: [vue()],
  resolve: { alias: [
    { find: 'markstream-vue/index.css', replacement: path.join(repo, 'src/index.css') },
    { find: 'markstream-vue', replacement: path.join(repo, 'src/exports.ts') },
    { find: 'markstream-core', replacement: path.join(repo, 'packages/markstream-core/src/index.ts') },
    { find: 'stream-markdown-parser', replacement: path.join(repo, 'packages/markdown-parser/src/index.ts') },
  ] },
  server: { host: '127.0.0.1', fs: { allow: [repo] } },
})
const baseline = process.argv.includes('--baseline')
const baselineCSS = `.table-node .math-inline-wrapper, .table-node .math-inline-wrapper > .math-inline {
  max-inline-size: none !important;
  overflow: visible !important;
}`
const classic = process.argv.includes('--classic-scrollbar')
const screenshotDir = process.env.TABLE_SCREENSHOT_DIR
const expectedNeighbors = ['缩酮保护羰基', '硼氢化氧化、溴代', '格氏反应', '臭氧氧化裂解', '硼氢化氧化', '炔烃选择性还原']
async function assertScrolledToEnd(formula) {
  await formula.page().waitForFunction((el) => {
    const remaining = el.scrollWidth - el.clientWidth - el.scrollLeft
    const ink = el.querySelector('.katex-html').getBoundingClientRect()
    return el.scrollLeft > 0 && remaining <= 1 && ink.right <= el.getBoundingClientRect().left + el.clientWidth + 1
  }, await formula.elementHandle(), { timeout: 4000 })
  assert.deepEqual(await formula.evaluate(el => [el.closest('.table-node-wrapper').scrollLeft, window.scrollX]), [0, 0])
}

const metrics = ['LayoutCount', 'RecalcStyleCount', 'LayoutDuration', 'RecalcStyleDuration', 'ScriptDuration']
const issue = header + issueRows.join('\n')

async function checkOverlap(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('td .katex-html'), (formula) => {
    const cell = formula.closest('td')
    const rect = formula.getBoundingClientRect()
    const scroller = formula.closest('.math-inline')
    const box = formula.closest('.math-inline-wrapper').getBoundingClientRect()
    const right = cell.getBoundingClientRect().right
    const y = rect.top + rect.height / 2
    const x = right + 3
    const hit = document.elementFromPoint(x, y)
    return {
      crossesBoundary: rect.right > x,
      wrapperContained: box.right <= right,
      scrollRange: getComputedStyle(scroller).overflowX === 'auto' ? scroller.scrollWidth - scroller.clientWidth : 0,
      neighborHit: Boolean(hit && cell.nextElementSibling.contains(hit)),
    }
  }))
}

async function measureStream(page, cdp) {
  const traceEvents = []
  const collect = ({ value }) => traceEvents.push(...value)
  const readMetrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]))
  const history = `${issueRows.join('\n')}\n`
  const extra = Array.from({ length: 80 }, (_, i) => `| ${i} | increment ${'x'.repeat(120)} | row ${i} |\n`).join('')
  const tail = history + extra
  const chunks = tail.match(/[\s\S]{1,96}/g)
  await page.evaluate(async (prefix) => {
    await window.updateMarkdown(prefix)
    await document.fonts.ready
  }, header)
  await page.locator('table th').first().waitFor()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
  cdp.on('Tracing.dataCollected', collect)
  await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline.frame' })
  const before = await readMetrics()
  const result = await page.evaluate(async ({ header, chunks }) => {
    const frames = []
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const table = document.querySelector('.table-node')
    const wrapper = table.parentElement
    const headers = [...table.tHead.rows[0].cells]
    const firstMath = new Map()
    let firstRow
    let text = header
    let stable = true
    let unexpectedTypes = 0
    let regressedMath = 0
    for (const chunk of [...chunks, null]) {
      text += chunk ?? ''
      await window.updateMarkdown(text, chunk === null)
      const start = performance.now()
      await frame()
      frames.push(performance.now() - start)
      stable &&= document.querySelector('.table-node') === table && headers.every((cell, i) => table.tHead.rows[0].cells[i] === cell)
      const row = table.tBodies[0].rows[0]
      if (row) {
        firstRow ??= row
        stable &&= row === firstRow
      }
      const types = [...document.querySelectorAll('#app > .markdown-renderer > [data-node-type]')]
      if (types.length !== 1 || types[0].dataset.nodeType !== 'table')
        unexpectedTypes++
      for (const row of [...table.tBodies[0].rows].slice(0, 5)) {
        const math = row.querySelector('[data-markstream-math="inline"]')
        if (firstMath.has(row) && (firstMath.get(row) !== math || math?.dataset.markstreamMode !== 'katex'))
          regressedMath++
        if (math?.dataset.markstreamMode === 'katex')
          firstMath.set(row, math)
      }
    }
    await frame()
    frames.sort((a, b) => a - b)
    return { stable, unexpectedTypes, regressedMath, renderedMathRows: firstMath.size, rows: table.tBodies[0].rows.length, p95FrameWaitMs: Number(frames[Math.floor(frames.length * 0.95)].toFixed(2)), scroll: [wrapper.scrollLeft, window.scrollX, window.scrollY] }
  }, { header, chunks })
  const after = await readMetrics()
  const complete = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve))
  await cdp.send('Tracing.end')
  await complete
  cdp.off('Tracing.dataCollected', collect)
  const timings = Object.fromEntries(metrics.map(key => [key, Number((after[key] - before[key]).toFixed(4))]))
  return { ...result, ...timings, paint: traceEvents.filter(event => event.name === 'Paint').length }
}

let browser
try {
  await server.listen()
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROME_PATH,
    ...(classic ? { ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--disable-features=OverlayScrollbar'] } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 600, height: 760 }, reducedMotion: 'reduce' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(server.resolvedUrls.local[0])
  await page.waitForFunction(() => window.updateMarkdown)
  if (classic)
    await page.addStyleTag({ content: '* { scrollbar-width: auto !important; } ::-webkit-scrollbar { width: 12px; height: 12px; }' })
  // This restores the old overflow behaviour on the same build for paired browser traces.
  if (baseline)
    await page.addStyleTag({ content: baselineCSS })
  await page.evaluate(text => window.updateMarkdown(text, true), issue)
  const table = page.locator('table.table-node')
  await table.locator('.katex-html').last().waitFor()
  await page.evaluate(() => document.fonts.ready)
  assert.equal(await table.locator('.katex-html').count(), 5)
  assert.deepEqual(await table.locator('tbody td:last-child').allTextContents(), expectedNeighbors)
  const overlap = await checkOverlap(page)
  assert.ok(overlap.some(row => row.crossesBoundary), 'fixture must overflow a column')
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true })
    await table.screenshot({ path: path.join(screenshotDir, baseline ? 'before.png' : 'after.png') })
  }
  if (baseline) {
    assert.ok(overlap.some(row => !row.neighborHit), 'baseline must reproduce the overlap')
  }
  else {
    assert.ok(overlap.every(row => row.neighborHit && row.wrapperContained), 'wide math must not cover the neighboring cell')
    const wideFormula = table.locator('tbody tr:nth-child(3) .math-inline')
    const scrollbarHeight = await wideFormula.evaluate(el => el.offsetHeight - el.clientHeight)
    if (classic)
      assert.ok(scrollbarHeight > 0, 'classic mode must test an actual non-overlay scrollbar')
    await wideFormula.hover()
    await page.mouse.wheel(1000, 0)
    await assertScrolledToEnd(wideFormula)
    await wideFormula.evaluate(el => el.scrollLeft = 0)
    await table.getByRole('button', { name: 'Resize columns 2 and 3' }).focus()
    for (let i = 0; i < 8 && !await wideFormula.evaluate(el => el === document.activeElement); i++)
      await page.keyboard.press('Tab')
    assert.ok(await wideFormula.evaluate(el => el === document.activeElement), 'wide formula must be reachable by keyboard')
    await page.keyboard.press('End')
    // Some Chromium builds route End to vertical scrolling; Right reliably scrolls the focused horizontal box.
    for (let i = 0; i < 8; i++)
      await page.keyboard.press('ArrowRight')
    await assertScrolledToEnd(wideFormula)
    if (screenshotDir)
      await table.screenshot({ path: path.join(screenshotDir, 'scrolled-end.png') })
    const scrolledFormula = await wideFormula.elementHandle()
    const offset = await scrolledFormula.evaluate(el => el.scrollLeft)
    await page.evaluate(async (text) => {
      await window.updateMarkdown(text)
      await window.updateMarkdown(text, true)
    }, [issue, '| J | extra | still visible |'].join('\n'))
    assert.ok(await scrolledFormula.evaluate(el => el.isConnected))
    assert.equal(await scrolledFormula.evaluate(el => el.scrollLeft), offset)
    await wideFormula.evaluate(el => el.blur())
    await page.mouse.move(0, 0)
  }

  await page.setViewportSize({ width: 360, height: 760 })
  const narrowOverlap = await checkOverlap(page)
  assert.ok(narrowOverlap.some(row => row.crossesBoundary))
  if (!baseline) {
    assert.ok(narrowOverlap.every(row => row.neighborHit && row.wrapperContained), 'wide math must also stay inside its cell at mobile widths')
    const wideFormula = table.locator('tbody tr:nth-child(3) .math-inline')
    const box = await wideFormula.boundingBox()
    const touch = await page.context().newCDPSession(page)
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await wideFormula.evaluate(el => el.scrollLeft = 0)
    await touch.send('Input.synthesizeScrollGesture', {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      xDistance: -400,
      gestureSourceType: 'touch',
      preventFling: true,
    })
    await assertScrolledToEnd(wideFormula)
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await touch.detach()
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0)
  await page.setViewportSize({ width: 600, height: 760 })

  // The separator and math delimiters arrive across separate updates. Once the table
  // is recognizable, neither closing the separator nor appending math can change its identity.
  await page.evaluate(async () => {
    await window.updateMarkdown('')
    await window.updateMarkdown('| X | Y |\n|:-')
  })
  await table.waitFor()
  assert.equal(await table.getAttribute('aria-busy'), 'true')
  const tableHandle = await table.elementHandle()
  await page.evaluate(() => window.updateMarkdown('| X | Y |\n|:---|---:|\n| start $a'))
  await page.locator('table.table-node[aria-busy="false"]').waitFor()
  await table.locator('[data-markstream-math="inline"]').waitFor()
  assert.ok(await tableHandle.evaluate(el => el === document.querySelector('table.table-node')))
  await page.evaluate(() => window.updateMarkdown('| X | Y |\n|:---|---:|\n| start $a+b$ | other |'))
  await table.locator('.katex').waitFor()
  assert.equal(await table.locator('[data-markstream-math="inline"]').count(), 1)
  assert.ok(await tableHandle.evaluate(el => el === document.querySelector('table.table-node')))

  await page.evaluate(() => window.scrollTo(0, 0))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const cpuRate = Number(process.env.TABLE_CPU_RATE ?? 1)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
  const results = []
  for (let i = 0, runs = Number(process.env.TABLE_REPEATS ?? 1); i < runs; i++) {
    await page.evaluate(() => window.updateMarkdown(''))
    const stream = await measureStream(page, cdp)
    assert.equal(stream.stable, true)
    assert.equal(stream.unexpectedTypes, 0)
    assert.equal(stream.regressedMath, 0)
    assert.equal(stream.renderedMathRows, 5)
    assert.equal(stream.rows, 86)
    assert.deepEqual(stream.scroll, [0, 0, 0])
    results.push(stream)
  }
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

  // Check geometry separately from the performance trace to avoid forced layout on measured frames.
  const sampleGeometry = () => page.evaluate(async ({ header, issueRows }) => {
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const samples = []
    let text = header
    await window.updateMarkdown('')
    window.scrollTo(0, 20)
    let expectedMath = 0
    for (const row of ['', ...issueRows, null]) {
      if (row)
        text += `${row}\n`
      await window.updateMarkdown(text, row === null)
      await nextFrame()
      const table = document.querySelector('table.table-node')
      if (row?.includes(String.raw`\(`)) {
        expectedMath++
        const deadline = performance.now() + 4000
        while (table.querySelectorAll('.katex-html').length < expectedMath && performance.now() < deadline)
          await nextFrame()
        const actualMath = table.querySelectorAll('.katex-html').length
        if (actualMath !== expectedMath)
          throw new Error(`Expected ${expectedMath} KaTeX formulas, got ${actualMath} in ${table.tBodies[0].rows.length} rows for ${row}`)
        await document.fonts.ready
      }
      const wrapper = table.parentElement
      const cols = [...table.tHead.rows[0].cells].map(cell => Math.round(cell.getBoundingClientRect().right * 10) / 10)
      const rowHeights = [...table.tBodies[0].rows].map(r => r.offsetHeight)
      const mathOffsets = [...table.querySelectorAll('.katex-html')].map((el) => {
        const offset = el.getBoundingClientRect().top - el.closest('td').getBoundingClientRect().top
        return Math.round(offset * 10) / 10
      })
      const bars = [...table.tBodies[0].rows].map((row) => {
        const math = row.querySelector('.math-inline')
        return math ? math.offsetHeight - math.clientHeight : 0
      })
      samples.push({ cols, rowHeights, mathOffsets, bars, scroll: [window.scrollX, window.scrollY, wrapper.scrollLeft], pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth })
    }
    return samples
  }, { header, issueRows })
  const geometry = await sampleGeometry()
  if (!baseline) {
    const oldStyle = await page.addStyleTag({ content: baselineCSS })
    const oldGeometry = await sampleGeometry()
    await oldStyle.evaluate(el => el.remove())
    for (const [i, sample] of geometry.entries()) {
      const old = oldGeometry[i]
      assert.deepEqual(sample.cols, old.cols)
      assert.deepEqual(sample.scroll, old.scroll)
      assert.equal(sample.pageOverflow, old.pageOverflow)
      for (const [row, height] of sample.rowHeights.entries()) {
        assert.ok(Math.abs(height - old.rowHeights[row]) <= sample.bars[row] + 1, 'scrollbar space may affect its own row only')
      }
    }
  }
  for (const [i, sample] of geometry.entries()) {
    assert.deepEqual(sample.cols, geometry[0].cols)
    const preceding = geometry[i - 1]
    if (preceding) {
      // The preceding last row may gain a 1px bottom border when another row arrives.
      const settledRows = preceding.rowHeights.slice(0, -1)
      assert.deepEqual(sample.rowHeights.slice(0, settledRows.length), settledRows)
    }
    assert.deepEqual(sample.scroll, [0, 20, 0])
    assert.equal(sample.pageOverflow, 0)
  }
  const handle = table.getByRole('button', { name: 'Resize columns 2 and 3' })
  const sizes = () => table.locator('thead th').evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().width))
  const initial = await sizes()
  const grip = await handle.boundingBox()
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(grip.x - 24 + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.up()
  const resized = await sizes()
  assert.equal(await table.locator('colgroup col').count(), 3)
  assert.ok(initial[1] - resized[1] > 20 && resized[2] - initial[2] > 20)
  if (!baseline) {
    const afterDrag = await checkOverlap(page)
    assert.equal(afterDrag.length, 5)
    assert.ok(afterDrag.every(row => row.neighborHit && row.wrapperContained), 'dragging must not reintroduce overlap')
    assert.ok(afterDrag[2].scrollRange > 0, 'resized formula must remain scrollable')
  }
  const ticks = String.fromCharCode(96)
  const codeMarkdown = `${header}| A | ${ticks}${'abcdef'.repeat(28)}${ticks} | visible |`
  await page.evaluate(text => window.updateMarkdown(text, true), codeMarkdown)
  const inlineCode = table.locator('td code')
  assert.ok(await inlineCode.evaluate((code) => {
    const edge = code.closest('td').getBoundingClientRect().right
    const lines = [...code.getClientRects()]
    return lines.length > 1 && lines.every(line => line.right <= edge)
  }), 'long inline code must still wrap inside the cell')
  if (!baseline) {
    await page.evaluate(() => window.updateMarkdown('| $a$ | topic |\n| --- | --- |\n| text | other |', true))
    const headerMath = table.locator('thead .math-inline')
    await headerMath.locator('.katex-html').waitFor()
    assert.equal(await headerMath.evaluate(el => el.scrollWidth - el.clientWidth), 0, 'short formulas must not gain a scrollbar')
  }
  if (!baseline) {
    for (const alignment of [':---:', '---:']) {
      const alignedTable = ['| row | formula | neighbor |', ['| --- |', alignment, '| --- |'].join(' '), issueRows[2]].join('\n')
      await page.evaluate(text => window.updateMarkdown(text, true), alignedTable)
      const formula = table.locator('tbody .math-inline')
      await formula.locator('.katex-html').waitFor()
      const startVisible = await formula.evaluate((el) => {
        el.scrollLeft = 0
        return el.querySelector('.katex-html').getBoundingClientRect().left >= el.getBoundingClientRect().left - 1
      })
      assert.ok(startVisible, 'formula start must be reachable in aligned columns')
      await formula.evaluate(el => el.scrollLeft = el.scrollWidth)
      await assertScrolledToEnd(formula)
    }
  }
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ browser: browser.version(), baseline, classic, cpuRate, overlap, geometry, results }, null, 2))
}
finally {
  await browser?.close()
  await server.close()
}
