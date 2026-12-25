export interface RegisterHighlightOptions {
  themes?: readonly string[]
  langs?: readonly string[]
}

export interface ShikiRendererOptions {
  theme?: string
  themes?: readonly string[]
  langs?: readonly string[]
}

export interface RuntimeShikiRegistrationConfig {
  key: string
  registerOptions: RegisterHighlightOptions
  rendererOptions: Pick<ShikiRendererOptions, 'themes' | 'langs'>
  ignoredLangs: boolean
}

export type RegisterHighlightFn
  = (opts?: RegisterHighlightOptions) => Promise<unknown> | unknown

type SharedHighlightRegistrationStatus = 'ready'

type HighlightRegistrationTaskMap = Map<
  string,
  Promise<SharedHighlightRegistrationStatus>
>

interface HighlightRegistrationState {
  inFlight: HighlightRegistrationTaskMap
  completed: Set<string>
  tail: Promise<unknown>
  registeredAllLangs: boolean
  registeredThemes: string[]
  registeredLangs: string[]
}

const sharedHighlightRegistrationStates = new WeakMap<
  RegisterHighlightFn,
  HighlightRegistrationState
>()

function getHighlightRegistrationState(registerHighlight: RegisterHighlightFn) {
  let state = sharedHighlightRegistrationStates.get(registerHighlight)
  if (!state) {
    state = {
      inFlight: new Map(),
      completed: new Set(),
      registeredAllLangs: false,
      registeredThemes: [],
      registeredLangs: [],
      tail: Promise.resolve(),
    }
    sharedHighlightRegistrationStates.set(registerHighlight, state)
  }
  return state
}

function appendUnique(base: readonly string[], incoming?: readonly string[]) {
  if (!incoming?.length)
    return [...base]

  const next = [...base]
  const seen = new Set(next)

  for (const value of incoming) {
    if (!seen.has(value)) {
      seen.add(value)
      next.push(value)
    }
  }

  return next
}

function hasAnyRegisterValues(opts: RegisterHighlightOptions) {
  return Boolean(opts.themes?.length || opts.langs?.length)
}

function hasAllValues(registered: readonly string[], requested?: readonly string[]) {
  if (!requested?.length)
    return true

  const registeredSet = new Set(registered)
  return requested.every(value => registeredSet.has(value))
}

function hasAllLangValues(state: HighlightRegistrationState, requested?: readonly string[]) {
  if (!requested?.length)
    return true
  if (state.registeredAllLangs)
    return true
  return hasAllValues(state.registeredLangs, requested)
}

function isRegistrationCovered(
  state: HighlightRegistrationState,
  opts: RegisterHighlightOptions,
) {
  return hasAnyRegisterValues(opts)
    && hasAllValues(state.registeredThemes, opts.themes)
    && hasAllLangValues(state, opts.langs)
}

function getCumulativeRegisterOptions(
  state: HighlightRegistrationState,
  opts: RegisterHighlightOptions,
): RegisterHighlightOptions {
  if (!hasAnyRegisterValues(opts))
    return opts

  const nextThemes = appendUnique(state.registeredThemes, opts.themes)
  const nextLangs = state.registeredAllLangs
    ? []
    : appendUnique(state.registeredLangs, opts.langs)

  return {
    ...(nextThemes.length ? { themes: nextThemes } : {}),
    ...(nextLangs.length ? { langs: nextLangs } : {}),
  }
}

// Shiki ids are not display/icon ids; keep this map limited to safe Shiki aliases.
const SHIKI_LANGUAGE_ALIAS_MAP: Record<string, string> = {
  'plain': 'plaintext',
  'text': 'plaintext',
  'txt': 'plaintext',

  'js': 'javascript',
  'mjs': 'javascript',
  'cjs': 'javascript',

  'ts': 'typescript',
  'mts': 'typescript',
  'cts': 'typescript',

  'golang': 'go',

  'py': 'python',
  'rb': 'ruby',
  'rs': 'rust',
  'kt': 'kotlin',
  'kts': 'kotlin',
  'md': 'markdown',
  'yml': 'yaml',

  'sh': 'shellscript',
  'bash': 'shellscript',
  'zsh': 'shellscript',
  'shell': 'shellscript',
  'shellscript': 'shellscript',

  'ps': 'powershell',
  'ps1': 'powershell',
  'pwsh': 'powershell',

  'c++': 'cpp',
  'c#': 'csharp',
  'cs': 'csharp',

  'objc': 'objective-c',
  'objectivec': 'objective-c',
  'objective-c': 'objective-c',
  'objectivecpp': 'objective-cpp',
  'objective-c++': 'objective-cpp',
  'objective-cpp': 'objective-cpp',
}

export function getLanguageBaseToken(rawLang?: string | null) {
  const trimmed = String(rawLang ?? '').trim()
  if (!trimmed)
    return ''

  const [firstToken = ''] = trimmed.split(/\s+/)
  return firstToken.split(':')[0]?.trim().toLowerCase() ?? ''
}

const DISPLAY_LANGUAGE_ALIAS_MAP: Record<string, string> = {
  'js': 'javascript',
  'mjs': 'javascript',
  'cjs': 'javascript',
  'ts': 'typescript',
  'golang': 'go',
  'py': 'python',
  'rb': 'ruby',
  'sh': 'shell',
  'bash': 'shell',
  'zsh': 'shell',
  'shellscript': 'shell',
  'bat': 'shell',
  'batch': 'shell',
  'ps1': 'powershell',
  'plaintext': 'plain',
  'text': 'plain',
  'txt': 'plain',
  'c++': 'cpp',
  'c#': 'csharp',
  'cs': 'csharp',
  'objective-c': 'objectivec',
  'objective-c++': 'objectivecpp',
  'yml': 'yaml',
  'md': 'markdown',
  'rs': 'rust',
  'kt': 'kotlin',
}

export function normalizeLanguageIdentifier(lang?: string | null): string {
  const token = getLanguageBaseToken(lang)
  return Object.prototype.hasOwnProperty.call(DISPLAY_LANGUAGE_ALIAS_MAP, token)
    ? DISPLAY_LANGUAGE_ALIAS_MAP[token]!
    : token
}

export function resolveLanguageId(lang?: string | null): string {
  const canonical = normalizeLanguageIdentifier(lang)
  if (!canonical)
    return 'plaintext'
  switch (canonical) {
    case 'plain':
      return 'plaintext'
    case 'shell':
      return 'zsh'
    case 'objectivec':
      return 'objective-c'
    case 'objectivecpp':
      return 'objective-cpp'
    default:
      return canonical
  }
}

export function normalizeShikiLanguage(rawLang?: string | null) {
  const token = getLanguageBaseToken(rawLang)
  return Object.prototype.hasOwnProperty.call(SHIKI_LANGUAGE_ALIAS_MAP, token)
    ? SHIKI_LANGUAGE_ALIAS_MAP[token]!
    : token
}

export function getShikiLanguageMatchKey(rawLang?: string | null) {
  return normalizeShikiLanguage(rawLang)
}

export function getShikiLangs(langs?: readonly unknown[]) {
  if (!Array.isArray(langs))
    return undefined

  const normalized = langs
    .filter((lang): lang is string => typeof lang === 'string')
    .map(lang => normalizeShikiLanguage(lang))
    .filter(Boolean)

  const unique = Array.from(new Set(normalized)).sort()

  return unique.length > 0 ? unique : undefined
}

export function getShikiThemes(themes?: readonly unknown[]) {
  if (!Array.isArray(themes))
    return undefined

  const unique: string[] = []
  const seen = new Set<string>()

  for (const theme of themes) {
    if (typeof theme !== 'string')
      continue

    const normalized = theme.trim()
    if (!normalized || seen.has(normalized))
      continue

    seen.add(normalized)
    unique.push(normalized)
  }

  return unique.length > 0 ? unique : undefined
}

function getShikiThemesKey(themes?: readonly unknown[]) {
  return getShikiThemes(themes)?.join('\u0000') ?? ''
}

export function getShikiRendererOptions(
  themes?: readonly unknown[],
  langs?: readonly unknown[],
): Pick<ShikiRendererOptions, 'themes' | 'langs'> {
  return getRegisterHighlightOptions(themes, langs)
}

export function getRegisterHighlightOptions(
  themes?: readonly unknown[],
  langs?: readonly unknown[],
): RegisterHighlightOptions {
  const shikiThemes = getShikiThemes(themes)
  const shikiLangs = getShikiLangs(langs)

  return {
    ...(shikiThemes?.length ? { themes: shikiThemes } : {}),
    ...(shikiLangs?.length ? { langs: shikiLangs } : {}),
  }
}

export function getHighlightRegistrationKey(themes?: readonly unknown[], langs?: readonly unknown[]) {
  const themesKey = getShikiThemesKey(themes)
  const langsKey = getShikiLangs(langs)?.join('\u0000') ?? ''

  return `${themesKey}\u0000\u0000${langsKey}`
}

export function getRuntimeShikiRegistrationConfig(
  themes?: readonly unknown[],
  langs?: readonly unknown[],
  options: {
    hasRegisterHighlight: boolean
    hasCreateRenderer: boolean
  } = {
    hasRegisterHighlight: true,
    hasCreateRenderer: true,
  },
): RuntimeShikiRegistrationConfig {
  const registerOptions = getRegisterHighlightOptions(themes, langs)
  const rendererOptions: Pick<ShikiRendererOptions, 'themes' | 'langs'> = {
    ...registerOptions,
  }

  const ignoredLangs = Boolean(
    rendererOptions.langs?.length
    && options.hasCreateRenderer
    && !options.hasRegisterHighlight,
  )

  if (ignoredLangs) {
    delete registerOptions.langs
    delete rendererOptions.langs
  }

  return {
    key: getHighlightRegistrationKey(rendererOptions.themes, rendererOptions.langs),
    registerOptions,
    rendererOptions,
    ignoredLangs,
  }
}

export async function registerHighlightOnce(
  registerHighlight: RegisterHighlightFn | undefined,
  opts: RegisterHighlightOptions = {},
  key?: string,
): Promise<SharedHighlightRegistrationStatus> {
  if (!registerHighlight)
    return 'ready'

  const normalizedOpts = getRegisterHighlightOptions(opts.themes, opts.langs)
  const normalizedKey = getHighlightRegistrationKey(
    normalizedOpts.themes,
    normalizedOpts.langs,
  )
  const registrationKey = key && key === normalizedKey ? key : normalizedKey

  const state = getHighlightRegistrationState(registerHighlight)
  if (state.completed.has(registrationKey))
    return 'ready'

  if (isRegistrationCovered(state, normalizedOpts)) {
    state.completed.add(registrationKey)
    return 'ready'
  }

  const cached = state.inFlight.get(registrationKey)
  if (cached)
    return cached

  // stream-markdown/Shiki registration mutates shared highlighter state, so
  // calls for the same registerHighlight implementation are serialized.
  const task = state.tail
    .catch(() => {})
    .then(() => {
      if (state.completed.has(registrationKey) || isRegistrationCovered(state, normalizedOpts)) {
        state.completed.add(registrationKey)
        return 'ready' as const
      }

      const cumulativeOptions = getCumulativeRegisterOptions(state, normalizedOpts)
      const cumulativeKey = getHighlightRegistrationKey(
        cumulativeOptions.themes,
        cumulativeOptions.langs,
      )

      if (state.completed.has(cumulativeKey) || isRegistrationCovered(state, cumulativeOptions)) {
        state.completed.add(registrationKey)
        state.completed.add(cumulativeKey)
        return 'ready' as const
      }

      return Promise.resolve(registerHighlight(cumulativeOptions)).then(() => {
        if (!hasAnyRegisterValues(cumulativeOptions)) {
          state.registeredAllLangs = true
        }
        else {
          state.registeredThemes = cumulativeOptions.themes
            ? [...cumulativeOptions.themes]
            : state.registeredThemes
          state.registeredLangs = cumulativeOptions.langs
            ? [...cumulativeOptions.langs]
            : state.registeredLangs
        }
        state.completed.add(cumulativeKey)
        return 'ready' as const
      })
    })
    .then(() => {
      state.completed.add(registrationKey)
      return 'ready' as const
    })
    .finally(() => {
      if (state.inFlight.get(registrationKey) === task)
        state.inFlight.delete(registrationKey)
    })

  state.inFlight.set(registrationKey, task)
  state.tail = task.catch(() => {})
  return task
}
