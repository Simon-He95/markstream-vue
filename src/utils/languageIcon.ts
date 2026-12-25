import { normalizeLanguageIdentifier, resolveLanguageId } from 'markstream-core'
import { shallowRef } from 'vue'
import { materialIconTheme } from '../icon-themes/material'
import {
  _setRevisionBumper,
  getThemeFallback,
  preloadActiveThemeExtended,
  registerIconTheme,
  resolveFromTheme,
} from '../icon-themes/registry'

export type LanguageIconResolver = (lang: string) => string | undefined | null

let userLanguageIconResolver: LanguageIconResolver | null = null

// Bump this ref when the async icon table is loaded so computed icon bindings can refresh.
export const languageIconsRevision = shallowRef(0)

// Wire the registry to bump our revision ref
_setRevisionBumper(() => {
  languageIconsRevision.value++
})

// ── Default theme: Material Icon Theme ─────────────────────────────────

registerIconTheme(materialIconTheme)

// ── Public API ──────────────────────────────────────────────────────────

export { normalizeLanguageIdentifier, resolveLanguageId }

export function setLanguageIconResolver(resolver?: LanguageIconResolver | null) {
  userLanguageIconResolver = resolver ?? null
}

export async function preloadExtendedLanguageIcons() {
  await preloadActiveThemeExtended()
}

export function getLanguageIcon(lang: string): string {
  // 1. User custom resolver is process-global (backward compat).
  if (userLanguageIconResolver) {
    const hit = userLanguageIconResolver(lang)
    if (hit != null && hit !== '')
      return hit
  }

  // 2. Active theme resolution
  const normalized = normalizeLanguageIdentifier(lang)
  const themeHit = resolveFromTheme(normalized)
  if (themeHit)
    return themeHit

  // 3. Fallback from active theme
  return getThemeFallback()
}

export const languageMap: Record<string, string> = {
  'js': 'JavaScript',
  'javascript': 'JavaScript',
  'ts': 'TypeScript',
  'typescript': 'TypeScript',
  'jsx': 'JSX',
  'tsx': 'TSX',
  'html': 'HTML',
  'css': 'CSS',
  'scss': 'SCSS',
  'json': 'JSON',
  'py': 'Python',
  'python': 'Python',
  'rb': 'Ruby',
  'go': 'Go',
  'java': 'Java',
  'c': 'C',
  'cpp': 'C++',
  'cs': 'C#',
  'csharp': 'C#',
  'php': 'PHP',
  'sh': 'Shell',
  'bash': 'Bash',
  'sql': 'SQL',
  'yaml': 'YAML',
  'md': 'Markdown',
  'd2': 'D2',
  'd2lang': 'D2',
  '': 'Plain Text',
  'plain': 'Plain Text',
}
