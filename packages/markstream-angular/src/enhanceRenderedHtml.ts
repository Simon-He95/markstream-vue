import type { NodeRendererCodeBlockProps, NodeRendererD2Props, NodeRendererInfographicProps, NodeRendererMermaidProps } from './components/shared/node-helpers'
import type { CodeBlockOptions, CodeBlockTheme, CodeBlockThemes } from './types/codeBlock'
import { applyMermaidThemeDirective, disposeOwnedD2Instance, sanitizeSvgElement } from 'markstream-core'
import { toSafeMermaidSvgMarkup } from 'stream-markdown-parser'
import { getD2 } from './optional/d2'
import { getInfographic } from './optional/infographic'
import { getKatex } from './optional/katex'
import { getMermaid } from './optional/mermaid'
import { getStreamDiffsRuntime } from './optional/streamDiffs'
import { extractRenderedSvg, toSafeSvgMarkup } from './sanitizeSvg'
import { createD2RenderSalt } from './utils/d2RenderSalt'
import { resolveLanguageId } from './utils/languageIcon'
import { createMermaidRenderId } from './utils/mermaidRenderId'
import { normalizeKaTeXRenderInput } from './utils/normalizeKaTeXRenderInput'
import { renderKaTeXWithBackpressure, setKaTeXCache, WORKER_BUSY_CODE } from './workers/katexWorkerClient'
import { canParseOffthread, findPrefixOffthread } from './workers/mermaidWorkerClient'

const rootHandles = new WeakMap<HTMLElement, RenderedHtmlEnhancementHandle>()
type MermaidTheme = 'light' | 'dark'

const DARK_THEME_OVERRIDES: Record<string, string> = {
  N1: '#E5E7EB',
  N2: '#CBD5E1',
  N3: '#94A3B8',
  N4: '#64748B',
  N5: '#475569',
  N6: '#334155',
  N7: '#0B1220',
  B1: '#60A5FA',
  B2: '#3B82F6',
  B3: '#2563EB',
  B4: '#1D4ED8',
  B5: '#1E40AF',
  B6: '#111827',
  AA2: '#22D3EE',
  AA4: '#0EA5E9',
  AA5: '#0284C7',
  AB4: '#FBBF24',
  AB5: '#F59E0B',
}

export interface EnhanceRenderedHtmlOptions {
  final?: boolean
  isDark?: boolean
  renderCodeBlocksAsPre?: boolean
  d2ThemeId?: number | null
  d2DarkThemeId?: number | null
  showTooltips?: boolean
  codeBlockOptions?: CodeBlockOptions
  codeBlockProps?: NodeRendererCodeBlockProps
  codeBlockDarkTheme?: CodeBlockTheme
  codeBlockLightTheme?: CodeBlockTheme
  themes?: CodeBlockThemes
  mermaidProps?: NodeRendererMermaidProps
  d2Props?: NodeRendererD2Props
  infographicProps?: NodeRendererInfographicProps
  onCopy?: (code: string) => void
  isCancelled?: () => boolean
}

export interface RenderedHtmlEnhancementHandle {
  dispose: () => void
}

export async function enhanceRenderedHtml(
  root: HTMLElement,
  options: EnhanceRenderedHtmlOptions = {},
): Promise<RenderedHtmlEnhancementHandle> {
  disposeRenderedHtmlEnhancements(root)

  const cleanupFns: Array<() => void> = []
  let disposed = false
  const isActive = () => !disposed && options.isCancelled?.() !== true
  const handle: RenderedHtmlEnhancementHandle = {
    dispose: () => {
      if (disposed)
        return
      disposed = true
      for (let index = cleanupFns.length - 1; index >= 0; index -= 1) {
        try {
          cleanupFns[index]?.()
        }
        catch {
          // Best-effort cleanup only.
        }
      }
      if (rootHandles.get(root) === handle)
        rootHandles.delete(root)
    },
  }

  rootHandles.set(root, handle)

  if (!isActive())
    return handle

  await renderKatex(root, isActive)
  if (!isActive())
    return handle

  await renderMermaid(root, cleanupFns, options, isActive)
  if (!isActive())
    return handle

  if (options.final !== false) {
    await renderInfographic(root, cleanupFns, options, isActive)
    if (!isActive())
      return handle

    await renderD2(root, cleanupFns, options, isActive)
    if (!isActive())
      return handle

    if (!options.renderCodeBlocksAsPre)
      await renderCodeBlocks(root, cleanupFns, options, isActive)
  }

  return handle
}

export function disposeRenderedHtmlEnhancements(root: HTMLElement | null | undefined) {
  if (!root)
    return
  const existing = rootHandles.get(root)
  existing?.dispose()
}

function readKatexSource(node: HTMLElement, selector: string) {
  const sourceElement = node.querySelector<HTMLElement>(selector)
  return {
    sourceElement,
    source: (sourceElement?.textContent || (!sourceElement ? node.textContent : '') || '').trim(),
  }
}

function resolveKatexRenderTarget(node: HTMLElement, selector: string) {
  return node.querySelector<HTMLElement>(selector)
}

function hasRenderedKatex(node: HTMLElement, selector: string) {
  const renderTarget = resolveKatexRenderTarget(node, selector)
  const scope = renderTarget || node
  return !!scope.querySelector('.katex, .katex-display')
}

function writeKatexMarkup(
  node: HTMLElement,
  renderTarget: HTMLElement | null,
  markup: string,
  options: { renderedClass?: string } = {},
) {
  if (renderTarget)
    renderTarget.innerHTML = markup
  else
    node.innerHTML = markup

  node.dataset.markstreamKatex = '1'
  if (options.renderedClass)
    node.classList.add(options.renderedClass)
}

function clearKatexMarkup(
  node: HTMLElement,
  renderTarget: HTMLElement | null,
  options: { renderedClass?: string } = {},
) {
  if (renderTarget)
    renderTarget.innerHTML = ''
  delete node.dataset.markstreamKatex
  delete node.dataset.markstreamKatexSource
  if (options.renderedClass)
    node.classList.remove(options.renderedClass)
}

async function renderKatex(root: HTMLElement, isActive: () => boolean) {
  const inlineNodes = Array.from(root.querySelectorAll<HTMLElement>('.markstream-nested-math'))
  for (const node of inlineNodes) {
    if (!isActive())
      return
    if (node.dataset.markstreamKatexManaged === '1')
      continue
    const { source } = readKatexSource(node, '.markstream-nested-math__source')
    const renderTarget = resolveKatexRenderTarget(node, '.markstream-nested-math__render')
    if (!source) {
      clearKatexMarkup(node, renderTarget)
      continue
    }
    if (
      node.dataset.markstreamKatex === '1'
      && node.dataset.markstreamKatexSource === source
      && hasRenderedKatex(node, '.markstream-nested-math__render')
    ) {
      continue
    }
    try {
      writeKatexMarkup(node, renderTarget, await renderKatexMarkup(source, node.dataset.display === 'block'))
      node.dataset.markstreamKatexSource = source
    }
    catch {
      clearKatexMarkup(node, renderTarget)
    }
  }

  const blockNodes = Array.from(root.querySelectorAll<HTMLElement>('.markstream-nested-math-block'))
  for (const node of blockNodes) {
    if (!isActive())
      return
    if (node.dataset.markstreamKatexManaged === '1')
      continue
    const { source } = readKatexSource(node, '.markstream-nested-math-block__source')
    const renderTarget = resolveKatexRenderTarget(node, '.markstream-nested-math-block__render')
    if (!source) {
      clearKatexMarkup(node, renderTarget, { renderedClass: 'markstream-nested-math-block--rendered' })
      continue
    }
    if (
      node.dataset.markstreamKatex === '1'
      && node.dataset.markstreamKatexSource === source
      && hasRenderedKatex(node, '.markstream-nested-math-block__render')
    ) {
      continue
    }
    try {
      writeKatexMarkup(node, renderTarget, await renderKatexMarkup(source, true), {
        renderedClass: 'markstream-nested-math-block--rendered',
      })
      node.dataset.markstreamKatexSource = source
    }
    catch {
      clearKatexMarkup(node, renderTarget, { renderedClass: 'markstream-nested-math-block--rendered' })
    }
  }
}

async function renderKatexMarkup(source: string, displayMode: boolean) {
  const normalizedSource = normalizeKaTeXRenderInput(source)
  try {
    return await renderKaTeXWithBackpressure(normalizedSource, displayMode, {
      timeout: 1500,
      waitTimeout: 0,
      maxRetries: 0,
    })
  }
  catch (error: any) {
    const code = error?.code || error?.name
    const isWorkerInitFailure = code === 'WORKER_INIT_ERROR' || error?.fallbackToRenderer
    const isBusyOrTimeout = code === WORKER_BUSY_CODE || code === 'WORKER_TIMEOUT'
    if (!isWorkerInitFailure && !isBusyOrTimeout)
      throw error
  }

  const katex = await getKatex()
  if (!katex)
    throw new Error('KaTeX renderer is not available.')

  const html = katex.renderToString(normalizedSource, {
    displayMode,
    throwOnError: false,
  })
  setKaTeXCache(normalizedSource, displayMode, html)
  return html
}

async function renderMermaid(
  root: HTMLElement,
  cleanupFns: Array<() => void>,
  options: EnhanceRenderedHtmlOptions,
  isActive: () => boolean,
) {
  const strictMode = options.mermaidProps?.isStrict !== false
  const mermaid = await getMermaid({
    startOnLoad: false,
    securityLevel: strictMode ? 'strict' : 'loose',
    suppressErrorRendering: true,
    ...(strictMode ? { flowchart: { htmlLabels: false } } : {}),
  })
  if (!mermaid || !isActive())
    return

  const codeNodes = Array.from(root.querySelectorAll<HTMLElement>('pre > code.language-mermaid'))
  for (const codeNode of codeNodes) {
    if (!isActive())
      return
    const pre = codeNode.parentElement as HTMLElement | null
    const source = (codeNode.textContent || '').trim()
    if (!pre || !source)
      continue

    const originalPre = pre.cloneNode(true) as HTMLElement
    const shell = createEnhancedBlockShell(
      'mermaid',
      'Mermaid',
      source,
      true,
      options,
      {
        showHeader: options.mermaidProps?.showHeader !== false,
      },
    )
    pre.replaceWith(shell.wrapper)

    try {
      const theme: MermaidTheme = options.isDark ? 'dark' : 'light'
      let sourceToRender = source
      if (options.final === false) {
        try {
          await canParseMermaidWithFallback(source, theme, mermaid, options)
        }
        catch (error: any) {
          if (error?.name === 'AbortError')
            return
          const prefix = await findMermaidPrefixCandidate(source, theme, options)
          if (!isActive())
            return
          if (!prefix) {
            shell.wrapper.replaceWith(originalPre)
            continue
          }
          sourceToRender = prefix
        }
      }

      const renderId = createMermaidRenderId()
      const rendered = await withTimeout(
        () => Promise.resolve(mermaid.render(renderId, applyMermaidThemeTo(sourceToRender, theme))),
        options.final === false
          ? Number(options.mermaidProps?.renderTimeoutMs ?? 2500)
          : Number(options.mermaidProps?.fullRenderTimeoutMs ?? 4000),
      )
      if (!isActive())
        return
      const svg = typeof rendered === 'string' ? rendered : rendered?.svg
      if (!svg)
        continue
      const safeSvg = toSafeMermaidSvgMarkup(svg)
      if (!safeSvg)
        continue
      shell.body.innerHTML = safeSvg
      shell.body.classList.add('markstream-angular-mermaid')
      shell.wrapper.dataset.markstreamMermaid = '1'
      if (options.mermaidProps?.enableMermaidInteractions === true && typeof rendered !== 'string') {
        try {
          rendered?.bindFunctions?.(shell.body)
        }
        catch {}
      }
      cleanupFns.push(() => {
        if (shell.wrapper.isConnected)
          shell.wrapper.replaceWith(originalPre.cloneNode(true))
      })
    }
    catch {
      shell.wrapper.replaceWith(originalPre)
    }
  }
}

function applyMermaidThemeTo(source: string, theme: MermaidTheme) {
  const themeValue = theme === 'dark' ? 'dark' : 'default'
  return applyMermaidThemeDirective(source, `%%{init: {"theme": "${themeValue}"}}%%\n`)
}

async function canParseMermaidWithFallback(
  source: string,
  theme: MermaidTheme,
  mermaid: any,
  options: EnhanceRenderedHtmlOptions,
) {
  const workerTimeout = Number(options.mermaidProps?.workerTimeoutMs ?? 1400)
  const parseTimeout = Number(options.mermaidProps?.parseTimeoutMs ?? 1800)
  try {
    const ok = await canParseOffthread(source, theme, workerTimeout)
    if (ok)
      return true
  }
  catch (error: any) {
    if (error?.name === 'AbortError')
      throw error
  }

  const themedSource = applyMermaidThemeTo(source, theme)
  if (typeof mermaid?.parse === 'function') {
    await withTimeout(() => Promise.resolve(mermaid.parse(themedSource)), parseTimeout)
    return true
  }

  const renderId = createMermaidRenderId('markstream-angular-mermaid-parse')
  await withTimeout(() => Promise.resolve(mermaid.render(renderId, themedSource)), parseTimeout)
  return true
}

async function findMermaidPrefixCandidate(
  source: string,
  theme: MermaidTheme,
  options: EnhanceRenderedHtmlOptions,
) {
  const workerTimeout = Number(options.mermaidProps?.workerTimeoutMs ?? 1400)
  try {
    const prefix = await findPrefixOffthread(source, theme, workerTimeout)
    if (prefix)
      return prefix
  }
  catch (error: any) {
    if (error?.name === 'AbortError')
      throw error
  }
  return getSafeMermaidPrefixCandidate(source)
}

function getSafeMermaidPrefixCandidate(source: string) {
  const lines = source.split('\n')
  while (lines.length > 0) {
    const lastRaw = lines[lines.length - 1]
    const last = lastRaw.trimEnd()
    if (!last) {
      lines.pop()
      continue
    }
    const looksDangling = /^[-=~>|<\s]+$/.test(last.trim())
      || /(?:--|==|~~|->|<-|-\||-\)|-x|o-|\|-|\.-)\s*$/.test(last)
      || /[-|><]$/.test(last)
      || /(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt)\s*$/i.test(last)
    if (!looksDangling)
      break
    lines.pop()
  }
  return lines.join('\n')
}

function withTimeout<T>(run: () => Promise<T>, timeoutMs: number) {
  if (!timeoutMs || timeoutMs <= 0)
    return run()

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = globalThis.setTimeout(() => {
      if (settled)
        return
      settled = true
      reject(new Error('Operation timed out'))
    }, timeoutMs)

    run()
      .then((value) => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        resolve(value)
      })
      .catch((error) => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
  })
}

async function renderInfographic(
  root: HTMLElement,
  cleanupFns: Array<() => void>,
  options: EnhanceRenderedHtmlOptions,
  isActive: () => boolean,
) {
  const InfographicClass = await getInfographic()
  if (!InfographicClass || !isActive())
    return

  const codeNodes = Array.from(root.querySelectorAll<HTMLElement>('pre[data-markstream-code-block="1"] > code.language-infographic'))
  for (const codeNode of codeNodes) {
    if (!isActive())
      return
    const pre = codeNode.parentElement as HTMLElement | null
    const source = codeNode.textContent || ''
    if (!pre || !source.trim())
      continue

    const originalPre = pre.cloneNode(true) as HTMLElement
    const shell = createEnhancedBlockShell('infographic', 'Infographic', source, true, options, {
      showHeader: options.infographicProps?.showHeader !== false,
    })
    shell.body.style.minHeight = '320px'
    shell.body.style.height = '360px'
    pre.replaceWith(shell.wrapper)

    try {
      const staging = document.createElement('div')
      const instance = new InfographicClass({
        container: staging,
        width: '100%',
        height: '100%',
      })
      instance.render(source)
      await Promise.resolve()
      if (!isActive()) {
        instance.destroy?.()
        shell.wrapper.replaceWith(originalPre)
        return
      }
      shell.body.replaceChildren(
        ...Array.from(staging.children).filter(child => child.tagName.toLowerCase() === 'svg' && sanitizeSvgElement(child) !== null),
      )

      let frameId: number | null = null
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        frameId = window.requestAnimationFrame(() => {
          const actualHeight = shell.body.scrollHeight
          if (actualHeight > 0)
            shell.body.style.height = `${Math.min(Math.max(actualHeight, 260), 720)}px`
        })
      }

      cleanupFns.push(() => {
        if (frameId != null && typeof window !== 'undefined')
          window.cancelAnimationFrame(frameId)
        instance.destroy?.()
        if (shell.wrapper.isConnected)
          shell.wrapper.replaceWith(originalPre.cloneNode(true))
      })
      shell.wrapper.dataset.markstreamInfographic = '1'
    }
    catch {
      shell.wrapper.replaceWith(originalPre)
    }
  }
}

async function renderD2(
  root: HTMLElement,
  cleanupFns: Array<() => void>,
  options: EnhanceRenderedHtmlOptions,
  isActive: () => boolean,
) {
  const D2Ctor = await getD2()
  if (!D2Ctor || !isActive())
    return

  const codeNodes = Array.from(root.querySelectorAll<HTMLElement>('pre[data-markstream-code-block="1"] > code.language-d2, pre[data-markstream-code-block="1"] > code.language-d2lang'))
  for (const codeNode of codeNodes) {
    if (!isActive())
      return
    const pre = codeNode.parentElement as HTMLElement | null
    const source = codeNode.textContent || ''
    if (!pre || !source.trim())
      continue

    const originalPre = pre.cloneNode(true) as HTMLElement
    const shell = createEnhancedBlockShell('d2', 'D2', source, true, options, {
      showHeader: options.d2Props?.showHeader !== false,
    })
    pre.replaceWith(shell.wrapper)

    let ownedInstance: any = null
    try {
      const created = createD2Instance(D2Ctor)
      const instance = created.instance
      ownedInstance = created.owned
      if (!instance || typeof instance.compile !== 'function' || typeof instance.render !== 'function')
        throw new TypeError('D2 instance is missing compile/render methods.')

      const compileResult = await instance.compile(source)
      const diagram = compileResult?.diagram ?? compileResult
      const baseRenderOptions = compileResult?.renderOptions ?? compileResult?.options ?? {}
      const resolvedThemeId = options.d2ThemeId ?? baseRenderOptions.themeID
      const resolvedDarkThemeId = options.d2DarkThemeId ?? baseRenderOptions.darkThemeID
      const renderOptions: Record<string, any> = { ...baseRenderOptions }
      renderOptions.themeID = options.isDark && resolvedDarkThemeId != null
        ? resolvedDarkThemeId
        : resolvedThemeId
      renderOptions.darkThemeID = null
      renderOptions.darkThemeOverrides = null
      if (options.isDark) {
        const baseOverrides = baseRenderOptions.themeOverrides && typeof baseRenderOptions.themeOverrides === 'object'
          ? baseRenderOptions.themeOverrides
          : null
        renderOptions.themeOverrides = {
          ...DARK_THEME_OVERRIDES,
          ...(baseOverrides || {}),
        }
      }

      renderOptions.salt = renderOptions.salt ?? createD2RenderSalt()
      const renderResult = await instance.render(diagram, renderOptions)
      if (!isActive())
        return
      const safeSvg = toSafeSvgMarkup(extractRenderedSvg(renderResult))
      if (!safeSvg)
        throw new Error('D2 render returned empty output.')

      shell.body.innerHTML = safeSvg
      shell.wrapper.dataset.markstreamD2 = '1'
      cleanupFns.push(() => {
        if (shell.wrapper.isConnected)
          shell.wrapper.replaceWith(originalPre.cloneNode(true))
      })
    }
    catch {
      shell.wrapper.replaceWith(originalPre)
    }
    finally {
      disposeOwnedD2Instance(ownedInstance)
    }
  }
}

async function renderCodeBlocks(
  root: HTMLElement,
  cleanupFns: Array<() => void>,
  options: EnhanceRenderedHtmlOptions,
  isActive: () => boolean,
) {
  const preNodes = Array.from(root.querySelectorAll<HTMLElement>('pre[data-markstream-code-block="1"]'))
  const fallbackWhiteSpace = options.codeBlockOptions?.overflow === 'scroll' ? 'pre' : 'pre-wrap'
  const maxHeight = options.codeBlockOptions?.maxHeight
  for (const pre of preNodes) {
    const codeNode = pre.querySelector<HTMLElement>('code')
    if (!codeNode)
      continue
    const normalizedLanguage = resolveCodeLanguage(pre, codeNode).trim().toLowerCase()
    if (normalizedLanguage === 'mermaid' || normalizedLanguage === 'infographic' || normalizedLanguage === 'd2' || normalizedLanguage === 'd2lang')
      continue
    pre.style.whiteSpace = fallbackWhiteSpace
    if (typeof maxHeight === 'number') {
      pre.style.maxHeight = `${maxHeight}px`
      pre.style.overflow = 'auto'
    }
  }

  const runtimeModule = await getStreamDiffsRuntime()
  if (!runtimeModule || typeof runtimeModule.createCodeBlockRuntime !== 'function' || !isActive())
    return

  for (const pre of preNodes) {
    if (!isActive())
      return
    const codeNode = pre.querySelector<HTMLElement>('code')
    if (!codeNode)
      continue

    const rawLanguage = resolveCodeLanguage(pre, codeNode)
    const normalizedLanguage = rawLanguage.trim().toLowerCase()
    if (normalizedLanguage === 'mermaid' || normalizedLanguage === 'infographic' || normalizedLanguage === 'd2' || normalizedLanguage === 'd2lang')
      continue

    const source = codeNode.textContent || ''
    const diff = pre.dataset.markstreamDiff === '1'
    const originalCode = decodeDataPayload(pre.dataset.markstreamOriginal)
    const updatedCode = decodeDataPayload(pre.dataset.markstreamUpdated)
    const language = resolveLanguageId(rawLanguage)
    const displayLanguage = rawLanguage.trim() || language
    const preStyle = typeof window !== 'undefined' ? window.getComputedStyle(pre) : null
    const codeStyle = typeof window !== 'undefined' ? window.getComputedStyle(codeNode) : null
    const measuredPreHeight = pre.getBoundingClientRect().height
    const fontSize = readCssPixels(codeStyle?.fontSize) ?? 13
    const lineHeight = readCssPixels(codeStyle?.lineHeight) ?? readCssPixels(preStyle?.lineHeight)
    const paddingTop = readCssPixels(preStyle?.paddingTop)
    const fontFamily = codeStyle?.fontFamily || preStyle?.fontFamily || undefined
    const shell = createEnhancedBlockShell(
      'code',
      diff ? `Diff / ${displayLanguage}` : `Code / ${displayLanguage}`,
      source,
      false,
      options,
      {
        showHeader: options.codeBlockProps?.showHeader !== false,
      },
    )
    shell.body.classList.add('markstream-angular-enhanced-block__body--code')
    const estimatedHeight = measuredPreHeight > 0
      ? Math.ceil(measuredPreHeight)
      : estimateCodeBlockHeight(diff ? updatedCode || source : source, diff)
    shell.body.style.minHeight = `${typeof maxHeight === 'number' ? Math.min(estimatedHeight, maxHeight) : estimatedHeight}px`
    if (typeof maxHeight === 'number') {
      shell.body.style.maxHeight = `${maxHeight}px`
      shell.body.style.overflow = 'auto'
    }
    if (preStyle) {
      shell.wrapper.style.marginTop = preStyle.marginTop
      shell.wrapper.style.marginRight = preStyle.marginRight
      shell.wrapper.style.marginBottom = preStyle.marginBottom
      shell.wrapper.style.marginLeft = preStyle.marginLeft
    }
    const originalPre = pre.cloneNode(true) as HTMLElement
    pre.replaceWith(shell.wrapper)

    const userOptions = { ...(options.codeBlockOptions ?? {}) } as Record<string, any>
    for (const key of [
      'maxHeight',
      'padding',
      'tabSize',
      'theme',
      'themes',
      'themeType',
      'language',
      'languages',
      'stream',
      'disableFileHeader',
      'onThemeChange',
      'renderCustomHeader',
      'renderHeaderMetadata',
      'renderHeaderPrefix',
    ])
      delete userOptions[key]
    const parseDiffOptions = userOptions.parseDiffOptions && typeof userOptions.parseDiffOptions === 'object'
      ? userOptions.parseDiffOptions as Record<string, unknown>
      : {}
    const nativeOptions = diff
      ? {
          diffStyle: 'split',
          expandUnchanged: false,
          collapsedContextThreshold: 5,
          hunkSeparators: 'line-info',
          ...userOptions,
          parseDiffOptions: { context: 2, ...parseDiffOptions },
        }
      : userOptions
    const configuredTheme = options.codeBlockProps?.theme
    const configuredThemes = options.codeBlockProps?.themes ?? options.themes
    const resolvedDarkTheme = typeof configuredTheme === 'string'
      ? configuredTheme
      : configuredTheme && typeof configuredTheme === 'object'
        ? configuredTheme.dark
        : options.codeBlockProps?.darkTheme ?? options.codeBlockDarkTheme ?? configuredThemes?.[0] ?? 'vitesse-dark'
    const resolvedLightTheme = typeof configuredTheme === 'string'
      ? configuredTheme
      : configuredTheme && typeof configuredTheme === 'object'
        ? configuredTheme.light
        : options.codeBlockProps?.lightTheme ?? options.codeBlockLightTheme ?? configuredThemes?.[1] ?? 'vitesse-light'
    const runtimeThemes = configuredThemes
      ? [configuredThemes[0], configuredThemes[1]]
      : [resolvedDarkTheme, resolvedLightTheme]
    const configuredUnsafeCSS = typeof nativeOptions.unsafeCSS === 'string' ? nativeOptions.unsafeCSS : ''
    const showLineNumbers = options.codeBlockProps?.showLineNumbers
      ?? options.codeBlockOptions?.disableLineNumbers !== true
    const syncGeometry = () => {
      shell.body.style.setProperty('--diffs-tab-size', String(options.codeBlockOptions?.tabSize ?? 4))
      const finalPaddingTop = options.codeBlockOptions?.padding ?? paddingTop
      if (finalPaddingTop != null)
        shell.body.style.setProperty('--diffs-gap-block', `${finalPaddingTop}px`)
      else
        shell.body.style.removeProperty('--diffs-gap-block')
    }
    syncGeometry()

    const helpers = runtimeModule.createCodeBlockRuntime({
      overflow: 'wrap',
      ...nativeOptions,
      themes: runtimeThemes,
      theme: options.isDark ? resolvedDarkTheme : resolvedLightTheme,
      themeType: options.isDark ? 'dark' : 'light',
      disableLineNumbers: !showLineNumbers,
      MAX_HEIGHT: options.codeBlockOptions?.maxHeight ?? 500,
      fontSize: options.codeBlockOptions?.fontSize ?? fontSize,
      ...(options.codeBlockOptions?.lineHeight ?? lineHeight ? { lineHeight: options.codeBlockOptions?.lineHeight ?? lineHeight } : {}),
      ...(options.codeBlockOptions?.fontFamily ?? fontFamily ? { fontFamily: options.codeBlockOptions?.fontFamily ?? fontFamily } : {}),
      stream: false,
      disableFileHeader: true,
      onThemeChange: syncGeometry,
      unsafeCSS: `[data-file], [data-diff] { --diffs-min-number-column-width-default: 2ch !important; }
${configuredUnsafeCSS}`.trim(),
    })

    try {
      if (diff && typeof helpers.createDiffEditor === 'function') {
        await helpers.createDiffEditor(
          shell.body,
          originalCode,
          updatedCode || source,
          language,
        )
      }
      else {
        await helpers.createEditor?.(
          shell.body,
          diff ? updatedCode || source : source,
          language,
        )
      }
      if (!isActive()) {
        try {
          helpers.cleanupEditor?.()
        }
        finally {
          if (shell.wrapper.parentNode)
            shell.wrapper.replaceWith(originalPre.cloneNode(true))
        }
        return
      }

      await helpers.setTheme?.(options.isDark ? resolvedDarkTheme : resolvedLightTheme)
      if (!isActive()) {
        try {
          helpers.cleanupEditor?.()
        }
        finally {
          if (shell.wrapper.parentNode)
            shell.wrapper.replaceWith(originalPre.cloneNode(true))
        }
        return
      }
      shell.wrapper.dataset.markstreamEnhanced = '1'
      if (diff)
        shell.wrapper.dataset.markstreamEnhancedDiff = '1'
      cleanupFns.push(() => {
        try {
          helpers.cleanupEditor?.()
        }
        finally {
          if (shell.wrapper.parentNode)
            shell.wrapper.replaceWith(originalPre.cloneNode(true))
        }
      })
    }
    catch {
      try {
        helpers.cleanupEditor?.()
      }
      catch {
        // Ignore cleanup failures during fallback.
      }
      shell.wrapper.replaceWith(originalPre)
    }
  }
}

function createD2Instance(D2Ctor: any): { instance: any | null, owned: any | null } {
  if (typeof D2Ctor === 'function') {
    const instance = new D2Ctor()
    if (instance && typeof instance.compile === 'function')
      return { instance, owned: instance }
    if (typeof D2Ctor.compile === 'function') {
      disposeOwnedD2Instance(instance)
      return { instance: D2Ctor, owned: null }
    }
  }

  if (D2Ctor?.D2 && typeof D2Ctor.D2 === 'function') {
    const instance = new D2Ctor.D2()
    return { instance, owned: instance }
  }

  if (typeof D2Ctor?.compile === 'function')
    return { instance: D2Ctor, owned: null }

  return { instance: null, owned: null }
}

function resolveCodeLanguage(pre: HTMLElement, codeNode: HTMLElement) {
  const explicit = pre.dataset.markstreamLanguage?.trim()
  if (explicit)
    return explicit

  const languageClass = Array.from(codeNode.classList).find(className => className.startsWith('language-'))
  return languageClass ? languageClass.slice('language-'.length) : 'plaintext'
}

function estimateCodeBlockHeight(source: string, diff: boolean) {
  const lineCount = Math.max(1, source.split('\n').length)
  const perLine = diff ? 20 : 18
  const base = diff ? 180 : 96
  return Math.min(520, base + lineCount * perLine)
}

function readCssPixels(value: string | null | undefined) {
  if (!value || value === 'normal')
    return undefined

  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function decodeDataPayload(value: string | null | undefined) {
  if (!value)
    return ''

  const globalBuffer = (globalThis as any)?.require?.('buffer')?.Buffer
  if (globalBuffer?.from)
    return globalBuffer.from(value, 'base64').toString('utf8')

  if (typeof globalThis.atob === 'function' && typeof TextDecoder !== 'undefined') {
    const binary = globalThis.atob(value)
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  }

  return ''
}

function createEnhancedBlockShell(
  kind: 'code' | 'd2' | 'infographic' | 'mermaid',
  label: string,
  source: string,
  showSourceDetails: boolean,
  options: EnhanceRenderedHtmlOptions,
  shellOptions: {
    showHeader?: boolean
  } = {},
) {
  const wrapper = document.createElement('div')
  wrapper.className = `markstream-angular-enhanced-block markstream-angular-enhanced-block--${kind}`

  if (shellOptions.showHeader !== false) {
    const header = document.createElement('div')
    header.className = 'markstream-angular-enhanced-block__header'

    const badge = document.createElement('span')
    badge.className = 'markstream-angular-enhanced-block__badge'
    badge.textContent = label

    header.appendChild(badge)
    header.appendChild(createHeaderActions(source, options, kind === 'code' ? options.codeBlockProps?.clipboardWriter : undefined))
    wrapper.appendChild(header)
  }

  const body = document.createElement('div')
  body.className = 'markstream-angular-enhanced-block__body'
  wrapper.appendChild(body)

  if (showSourceDetails) {
    const details = document.createElement('details')
    details.className = 'markstream-angular-enhanced-block__details'

    const summary = document.createElement('summary')
    summary.textContent = 'Source'
    details.appendChild(summary)

    const sourcePre = document.createElement('pre')
    sourcePre.className = 'markstream-angular-enhanced-block__source'
    const code = document.createElement('code')
    code.textContent = source
    sourcePre.appendChild(code)
    details.appendChild(sourcePre)

    wrapper.appendChild(details)
  }

  return { wrapper, body }
}

function createHeaderActions(source: string, options: EnhanceRenderedHtmlOptions, clipboardWriter?: NodeRendererCodeBlockProps['clipboardWriter']) {
  const actions = document.createElement('div')
  actions.className = 'markstream-angular-enhanced-block__actions'

  const copyButton = document.createElement('button')
  copyButton.type = 'button'
  copyButton.className = 'markstream-angular-enhanced-block__action'
  copyButton.textContent = 'Copy'
  if (options.showTooltips !== false)
    copyButton.title = 'Copy source'

  copyButton.addEventListener('click', async () => {
    if (clipboardWriter) {
      try {
        await clipboardWriter(source)
      }
      catch {
        return
      }
    }
    else {
      void copyText(source)
    }
    options.onCopy?.(source)
  })

  actions.appendChild(copyButton)
  return actions
}

async function copyText(source: string) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(source)
      return
    }
  }
  catch {
    // Fall through to the textarea fallback below.
  }

  if (typeof document === 'undefined')
    return

  const textarea = document.createElement('textarea')
  textarea.value = source
  textarea.setAttribute('readonly', 'true')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  textarea.select()
  try {
    document.execCommand('copy')
  }
  catch {
    // Ignore copy failures; the output callback still fires.
  }
  finally {
    textarea.remove()
  }
}
