import type { MarkdownIt } from '../markdown-it-types'
import type { MarkdownToken } from '../types'
import type { SyntheticLinkOrigin } from './linkTokenMetadata'
import { inferLinkifyDemotionContext, isDecodedFromRawPunycode, shouldDemoteFilenameLikeLinkify } from '../parser/linkifyHeuristics'
import { setSyntheticLinkOrigin } from './linkTokenMetadata'

// We hard-stop FULLWIDTH exclamation mark used as CJK punctuation.
// ASCII `!` is valid in URLs (path/query/fragment), so do not stop on it.
const LINKIFY_HARD_STOP_CHARS = ['！'] as const

type SyntheticLinkToken = MarkdownToken & {
  href?: string
  text?: string
  title?: string
  titleClosed?: boolean
  children?: MarkdownToken[] | null
}

function getSyntheticLinkOrigin(markup: string | undefined): SyntheticLinkOrigin {
  if (markup === 'linkify' || markup === 'autolink')
    return markup
  return 'recovery'
}

// Small helpers to reduce repetition when building token fragments
function textToken(content: string): MarkdownToken {
  return {
    type: 'text',
    content,
    raw: content,
  }
}

function pushEmOpen(arr: MarkdownToken[], type: number) {
  if (type === 1) {
    arr.push({ type: 'em_open', tag: 'em', nesting: 1 })
  }
  else if (type === 2) {
    arr.push({ type: 'strong_open', tag: 'strong', nesting: 1 })
  }
  else if (type === 3) {
    arr.push({ type: 'strong_open', tag: 'strong', nesting: 1 })
    arr.push({ type: 'em_open', tag: 'em', nesting: 1 })
  }
}

function pushEmClose(arr: MarkdownToken[], type: number) {
  if (type === 1) {
    arr.push({ type: 'em_close', tag: 'em', nesting: -1 })
  }
  else if (type === 2) {
    arr.push({ type: 'strong_close', tag: 'strong', nesting: -1 })
  }
  else if (type === 3) {
    arr.push({ type: 'em_close', tag: 'em', nesting: -1 })
    arr.push({ type: 'strong_close', tag: 'strong', nesting: -1 })
  }
}

function createLinkToken(
  text: string,
  href: string,
  loading: boolean,
  origin: SyntheticLinkOrigin = 'recovery',
): SyntheticLinkToken {
  let title = ''
  let titleClosed = false
  if (href.includes('"')) {
    const temps = href.split('"')
    href = temps[0].trim()
    title = temps[1].trim()
    // A third piece means the source closed the quote. The escaped quote in
    // `"a\"b` splits the same way but is not a closing one.
    titleClosed = temps.length > 2 && !temps[1].endsWith('\\')
  }
  return setSyntheticLinkOrigin({
    type: 'link',
    loading,
    href,
    title,
    // Only a placeholder is rebuilt from this source hint; a complete link keeps
    // no trace of it in the node it hands to consumers.
    ...(loading ? { titleClosed } : {}),
    text,
    children: [
      {
        type: 'text',
        content: text,
        raw: text,
      },
    ],
    raw: String(`[${text}](${href})`),
  }, origin)
}

function appendToLinkToken(link: SyntheticLinkToken, suffix: string) {
  if (!link || !suffix)
    return
  link.href = String(link.href ?? '') + suffix
  link.text = String(link.text ?? '') + suffix
  link.raw = String(`[${link.text}](${link.href})`)
  if (Array.isArray(link.children) && link.children.length) {
    const last = link.children[link.children.length - 1]
    if (last?.type === 'text') {
      last.content = String(last.content ?? '') + suffix
      last.raw = String(last.raw ?? '') + suffix
    }
    else {
      link.children.push(textToken(suffix))
    }
  }
}

function firstIndexOfAny(input: string, chars: readonly string[]) {
  let first = -1
  for (const ch of chars) {
    const idx = input.indexOf(ch)
    if (idx !== -1 && (first === -1 || idx < first))
      first = idx
  }
  return first
}

function getHrefFromLinkOpen(token: MarkdownToken) {
  const href = token.attrs?.find(attr => attr?.[0] === 'href')?.[1]
  return typeof href === 'string' ? href : ''
}

function setHrefOnLinkOpen(token: MarkdownToken, href: string) {
  if (!token)
    return
  token.attrs = Array.isArray(token.attrs) ? token.attrs : []
  const idx = token.attrs.findIndex(attr => attr?.[0] === 'href')
  if (idx >= 0)
    token.attrs[idx][1] = href
  else
    token.attrs.push(['href', href])
}

function collectLinkifyText(tokens: MarkdownToken[], openIndex: number, closeIndex: number) {
  let text = ''
  for (let index = openIndex + 1; index < closeIndex; index++) {
    const token = tokens[index]
    if (token?.type !== 'text' || typeof token.content !== 'string')
      return null
    text += token.content
  }
  return text || null
}

function firstUnmatchedFullwidthClosingParen(input: string) {
  let depth = 0
  for (let index = 0; index < input.length; index++) {
    const char = input[index]
    if (char === '（') {
      depth++
    }
    else if (char === '）') {
      if (depth === 0)
        return index
      depth--
    }
  }
  return -1
}

export function applyFixLinkTokens(md: MarkdownIt) {
  // Run after the inline rule so markdown-it has produced inline tokens
  // for block-level tokens; we then adjust each inline token's children
  // so downstream code receives corrected token arrays during the same
  // parsing pass.
  md.core.ruler.after('inline', 'fix_link_tokens', (state: unknown) => {
    const s = state as unknown as { tokens?: MarkdownToken[], env?: { __markstreamFinal?: boolean } }
    const toks = s.tokens ?? []
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]
      if (t && t.type === 'inline' && Array.isArray(t.children)) {
        try {
          t.children = fixLinkToken(t.children, typeof t.content === 'string' ? t.content : undefined, s.env?.__markstreamFinal === true)
        }
        catch (e) {
          // Swallow errors to avoid breaking parsing; keep original children
          // so parse still succeeds even if our fix fails for an unexpected shape.
          // Errors should be rare and indicate malformed token arrays.

          console.error('[applyFixLinkTokens] failed to fix inline children', e)
        }
      }
    }
  })
}

function fixLinkToken(tokens: MarkdownToken[], raw: string | undefined, final: boolean): MarkdownToken[] {
  // Need at least `link_open + text + link_close` for linkify/autolink fixes.
  // Keep this low to allow fixing `<https://...！suffix>` cases where inline children length is 3.
  if (tokens.length < 3)
    return tokens

  let hasInlineCode = false
  let hasLinkifyOpen = false
  let hasLinkOrEmCandidate = false
  for (let idx = 0; idx < tokens.length; idx++) {
    const tk = tokens[idx]
    const type = tk?.type
    if (type === 'code_inline') {
      hasInlineCode = true
    }
    else if (type === 'link_open') {
      hasLinkOrEmCandidate = true
      if (tk.markup === 'linkify')
        hasLinkifyOpen = true
    }
    else if (type === 'link_close' || type === 'link' || type === 'em_open') {
      hasLinkOrEmCandidate = true
    }
    else if (!hasLinkOrEmCandidate && type === 'text' && typeof tk.content === 'string' && tk.content.includes('](')) {
      hasLinkOrEmCandidate = true
    }
  }
  if (!hasLinkOrEmCandidate)
    return tokens

  const fullwidthParenDepthAtLink = hasLinkifyOpen ? new Map<MarkdownToken, number>() : undefined
  if (fullwidthParenDepthAtLink) {
    let fullwidthParenDepth = 0
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]
      if (token.type === 'link_open') {
        let closeIndex = -1
        for (let candidate = index + 1; candidate < tokens.length; candidate++) {
          if (tokens[candidate]?.type === 'link_close') {
            closeIndex = candidate
            break
          }
        }

        if (closeIndex !== -1 && token.markup === 'linkify') {
          fullwidthParenDepthAtLink.set(token, fullwidthParenDepth)
          const linkText = collectLinkifyText(tokens, index, closeIndex)
          const stopAt = fullwidthParenDepth > 0 && linkText
            ? firstUnmatchedFullwidthClosingParen(linkText)
            : -1
          if (stopAt !== -1 && linkText) {
            for (let ci = stopAt; ci < linkText.length; ci++) {
              const code = linkText.charCodeAt(ci)
              if (code === 0xFF08)
                fullwidthParenDepth++
              else if (code === 0xFF09 && fullwidthParenDepth > 0)
                fullwidthParenDepth--
            }
          }
        }

        if (closeIndex !== -1)
          index = closeIndex
        continue
      }
      if (token.type !== 'text' || typeof token.content !== 'string')
        continue
      const content = token.content
      for (let ci = 0; ci < content.length; ci++) {
        const code = content.charCodeAt(ci)
        if (code === 0xFF08)
          fullwidthParenDepth++
        else if (code === 0xFF09 && fullwidthParenDepth > 0)
          fullwidthParenDepth--
      }
    }
  }

  let linkifyDemotionContextResolved = false
  let cachedLinkifyDemotionContext: ReturnType<typeof inferLinkifyDemotionContext>
  const getLinkifyDemotionContext = () => {
    if (!linkifyDemotionContextResolved) {
      linkifyDemotionContextResolved = true
      cachedLinkifyDemotionContext = inferLinkifyDemotionContext(raw)
    }
    return cachedLinkifyDemotionContext
  }
  for (let i = 0; i <= tokens.length - 1; i++) {
    if (i < 0) {
      i = 0
    }
    const curToken = tokens[i]
    if (!curToken)
      break
    // Hard-stop certain punctuation for linkify-generated bare URLs.
    // Example: `https://a.com/x.png！文字` should become link `https://a.com/x.png` + text `！文字`.
    if (curToken.type === 'link_open' && (curToken.markup === 'linkify' || curToken.markup === 'autolink')) {
      let closeIdx = -1
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j]?.type === 'link_close') {
          closeIdx = j
          break
        }
      }
      if (closeIdx !== -1) {
        const linkText = collectLinkifyText(tokens, i, closeIdx)
        const href = getHrefFromLinkOpen(curToken)
        if (
          !hasInlineCode
          && curToken.markup === 'linkify'
          && linkText
          && !isDecodedFromRawPunycode(linkText, href, raw)
          && shouldDemoteFilenameLikeLinkify(linkText, getLinkifyDemotionContext())
        ) {
          tokens.splice(i, closeIdx - i + 1, textToken(linkText))
          continue
        }

        let stopAt = firstIndexOfAny(linkText ?? '', LINKIFY_HARD_STOP_CHARS)
        if (
          curToken.markup === 'linkify'
          && linkText?.includes('）')
          && (fullwidthParenDepthAtLink?.get(curToken) ?? 0) > 0
        ) {
          const fullwidthParenStop = firstUnmatchedFullwidthClosingParen(linkText)
          if (fullwidthParenStop !== -1 && (stopAt === -1 || fullwidthParenStop < stopAt))
            stopAt = fullwidthParenStop
        }

        const hrefStop = firstIndexOfAny(href, LINKIFY_HARD_STOP_CHARS)
        // Prefer splitting by the visible text token, but also trim href if it contains stop chars.
        let remainingStopAt = stopAt
        for (let j = i + 1; j < closeIdx; j++) {
          const t = tokens[j]
          if (t?.type !== 'text' || typeof t.content !== 'string')
            continue
          if (remainingStopAt >= t.content.length) {
            remainingStopAt -= t.content.length
            continue
          }
          if (remainingStopAt < 0)
            break

          const stopChar = t.content[remainingStopAt]
          const before = t.content.slice(0, remainingStopAt)
          let tail = t.content.slice(remainingStopAt)
          // Move remaining text tokens that were inside the linkify span to the tail.
          for (let k = j + 1; k < closeIdx; k++) {
            const tk = tokens[k]
            if (tk?.type === 'text' && typeof tk.content === 'string')
              tail += tk.content
          }

          t.content = before
          t.raw = before

          const removeCount = closeIdx - (j + 1)
          if (removeCount > 0) {
            tokens.splice(j + 1, removeCount)
            closeIdx = j + 1
          }

          let newHref = href
          if (stopChar === '！' && hrefStop !== -1) {
            newHref = href.slice(0, hrefStop)
          }
          else if (tail) {
            // linkify-it may percent-encode non-ASCII, so use encoded tail / stop-char to locate split point.
            const safeEncodeUri = (val: string) => {
              const wellFormed = typeof (val as any).toWellFormed === 'function'
                ? (val as any).toWellFormed()
                : val.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
              try {
                return encodeURI(wellFormed)
              }
              catch {
                return ''
              }
            }
            const encodedTail = safeEncodeUri(tail)
            if (encodedTail && href.endsWith(encodedTail)) {
              newHref = href.slice(0, href.length - encodedTail.length)
            }
            else {
              const encodedStop = stopChar ? safeEncodeUri(stopChar) : ''
              const idx = encodedStop ? href.indexOf(encodedStop) : -1
              if (idx !== -1)
                newHref = href.slice(0, idx)
            }
          }
          if (newHref !== href)
            setHrefOnLinkOpen(curToken, newHref)

          if (tail) {
            tokens.splice(closeIdx + 1, 0, textToken(tail))
          }

          break
        }
      }
    }
    if (hasInlineCode)
      continue
    if (curToken?.type === 'em_open' && tokens[i - 1]?.type === 'text' && tokens[i - 1].content?.endsWith('*')) {
      const beforeText = tokens[i - 1].content?.replace(/(\*+)$/, '') || ''
      tokens[i - 1].content = beforeText
      // 修改当前 type 'em_open' -> 'strong_open'
      curToken.type = 'strong_open'
      curToken.tag = 'strong'
      curToken.markup = '**'
      // 还需要把对应的 em_close 也修改为 strong_close
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j]?.type === 'em_close') {
          tokens[j].type = 'strong_close'
          tokens[j].tag = 'strong'
          tokens[j].markup = '**'
          break
        }
      }
    }
    // `](` has to touch: `[a] (url)` is text and a URL, not link syntax, and the
    // space between the bracket and the paren has to survive.
    else if (curToken?.type === 'text' && curToken.content?.endsWith('](') && tokens[i + 1]?.type === 'link_open') {
      const match = curToken.content!.match(/\[([^\]]+)\]/)
      if (match) {
        let beforeText = curToken.content!.slice(0, match.index)
        const emphasisMatch = beforeText.match(/(\*+)$/)
        // A label directly in front of the trailing `](` is hand-written link
        // syntax whose destination is still arriving: linkify only matched the
        // partial URL, so the folded node must stay an explicit link.
        const linkOpenMarkup = tokens[i + 1]?.markup
        const handWrittenLink = (linkOpenMarkup === 'linkify' || linkOpenMarkup === 'autolink')
          && (match.index ?? 0) + match[0].length === curToken.content!.length - 1
        const origin: SyntheticLinkOrigin = handWrittenLink
          ? 'explicit'
          : getSyntheticLinkOrigin(linkOpenMarkup)
        const replacerTokens = []
        if (emphasisMatch) {
          beforeText = beforeText.slice(0, emphasisMatch.index)
          if (beforeText)
            replacerTokens.push(textToken(beforeText))
          const text = match[1]
          const type = emphasisMatch[1].length
          pushEmOpen(replacerTokens, type)
          let href = tokens[i + 2]?.content || ''
          if (tokens[i + 4]?.type === 'text' && !tokens[i + 4].content?.startsWith(')')) {
            href += tokens[i + 4]?.content || ''
            tokens[i + 4].content = ''
          }
          replacerTokens.push(createLinkToken(text, href, !tokens[i + 4]?.content?.startsWith(')'), origin))
          pushEmClose(replacerTokens, type)
          if (tokens[i + 4]?.type === 'text') {
            const afterText = tokens[i + 4].content?.replace(/^\)\**/, '')
            if (afterText)
              replacerTokens.push(textToken(afterText))
            tokens.splice(i, 5, ...replacerTokens)
          }
          else {
            tokens.splice(i, 4, ...replacerTokens)
          }
        }
        else {
          if (beforeText)
            replacerTokens.push(textToken(beforeText))
          let text = match[1]
          const emphasisMatch = text.match(/^\*+/)
          if (emphasisMatch) {
            const type = emphasisMatch[0].length
            text = text.replace(/^\*+/, '').replace(/\*+$/, '')
            // Put emphasis inside the link children when the asterisks are inside the brackets
            // so link nodes will contain the emphasis node as a child.
            let href = tokens[i + 2]?.content || ''
            if (tokens[i + 4]?.type === 'text' && !tokens[i + 4].content?.startsWith(')')) {
              href += tokens[i + 4]?.content || ''
              tokens[i + 4].content = ''
            }
            // wrap the link with emphasis open/close tokens
            pushEmOpen(replacerTokens, type)
            replacerTokens.push(createLinkToken(text, href, !tokens[i + 4]?.content?.startsWith(')'), origin))
            pushEmClose(replacerTokens, type)
            // we've already pushed the link, skip the standard push below
            if (tokens[i + 4]?.type === 'text') {
              const afterText = tokens[i + 4].content?.replace(/^\)/, '')
              if (afterText)
                replacerTokens.push(textToken(afterText))
              tokens.splice(i, 5, ...replacerTokens)
            }
            else {
              tokens.splice(i, 4, ...replacerTokens)
            }
            if (i === 0) {
              i = replacerTokens.length - 1
            }
            else {
              i -= (replacerTokens.length + 1)
            }
            continue
          }
          let href = tokens[i + 2]?.content || ''
          if (tokens[i + 4]?.type === 'text' && !tokens[i + 4].content?.startsWith(')')) {
            href += tokens[i + 4]?.content || ''
            tokens[i + 4].content = ''
          }
          replacerTokens.push(createLinkToken(text, href, !tokens[i + 4]?.content?.startsWith(')'), origin))
          if (tokens[i + 4]?.type === 'text') {
            const afterText = tokens[i + 4].content?.replace(/^\)/, '')
            if (afterText)
              replacerTokens.push(textToken(afterText))
            tokens.splice(i, 5, ...replacerTokens)
          }
          else {
            tokens.splice(i, 4, ...replacerTokens)
          }
        }
        i -= (replacerTokens.length + 1)
        continue
      }
    }
    else if (curToken.type === 'link_open' && curToken.markup === 'linkify' && tokens[i - 1]?.type === 'text' && tokens[i - 1].content?.endsWith('](')) {
      if (tokens[i - 2]?.type === 'link_close') {
        // 合并link
        const replacerTokens = []
        const text = (tokens[i - 3].content || '')
        let href = curToken.attrs?.find(attr => attr[0] === 'href')?.[1] || ''

        if (tokens[i + 3]?.type === 'text') {
          const m = (tokens[i + 3]?.content ?? '').indexOf(')')
          const loading = m === -1
          if (m === -1) {
            href += (tokens[i + 3]?.content?.slice(0, m) || '')
            tokens[i + 3].content = ''
          }

          replacerTokens.push(createLinkToken(text, href, loading, 'linkify'))
          const afterText = tokens[i + 3].content?.replace(/^\)\**/, '')
          if (afterText)
            replacerTokens.push(textToken(afterText))
          tokens.splice(i - 4, 8, ...replacerTokens)
        }
        else {
          replacerTokens.push(setSyntheticLinkOrigin({
            type: 'link',
            loading: true,
            href,
            title: '',
            text,
            children: [
              {
                type: 'text',
                content: href,
                raw: href,
              },
            ],
            raw: String(`[${text}](${href})`),
          }, 'linkify'))
          tokens.splice(i - 4, 7, ...replacerTokens)
        }
        continue
      }
      else if (tokens[i - 1].content === '](' && tokens[i - 3]?.type === 'text' && tokens[i - 3].content?.endsWith(')')) {
        // 移除 i-3 的 link部分，合并到 link_open 下的 text中
        if (tokens[i - 2]?.type === 'strong_open') {
          const [beforeText, linText] = tokens[i - 3].content?.split('[**') || []
          tokens[i + 1].content = linText || ''
          tokens[i - 3].content = beforeText || ''
          tokens[i - 1].content = ''
        }
        else if (tokens[i - 2]?.type === 'em_open') {
          const [beforeText, linText] = tokens[i - 3].content?.split('[*') || []
          tokens[i + 1].content = linText || ''
          tokens[i - 3].content = beforeText || ''
          tokens[i - 1].content = ''
        }
        else {
          const [beforeText, linText] = tokens[i - 3].content?.split('[') || []
          tokens[i + 1].content = linText || ''
          tokens[i - 3].content = beforeText || ''
          tokens[i - 1].content = ''
        }
      }
    }
    if (
      curToken.type === 'link_close'
      && curToken.nesting === -1
      && tokens[i - 2]?.type === 'link_open'
      && tokens[i + 1]?.type === 'text'
      && tokens[i - 1]?.type === 'text'
    ) {
      // 修复链接后多余文本被包含在链接内的问题
      const text = tokens[i - 1].content || ''
      const attrs = tokens[i - 2].attrs || []
      const href = attrs.find(a => a[0] === 'href')?.[1] || ''
      const title = attrs.find(a => a[0] === 'title')?.[1] || ''
      let count = 3
      let deleteCount = 2
      const beforeText = tokens[i - 3]?.content || ''
      const emphasisMatch = beforeText.match(/^(\*+)$/)
      const replacerTokens: MarkdownToken[] = []
      if (emphasisMatch) {
        deleteCount += 1
        const type = emphasisMatch[1].length
        pushEmOpen(replacerTokens, type)
      }

      // In `[[label](inner)](outer)` the outer brackets are literal. Keep the
      // closing bracket and everything after it when finalizing the inner link.
      if (curToken.markup !== 'linkify' && tokens[i + 1]?.content?.startsWith('](') && !(final && !curToken.markup && beforeText.endsWith('['))) {
        count += 1
        for (let j = i + 1; j < tokens.length; j++) {
          const type = emphasisMatch ? emphasisMatch[1].length : tokens[i - 3].markup!.length
          const t = tokens[j]
          if (type === 1 && t.type === 'em_close') {
            break
          }
          else if (type === 2 && t.type === 'strong_close') {
            break
          }
          else if (type === 3) {
            if (t.type === 'em_close' || t.type === 'strong_close') {
              break
            }
          }
          count += 1
        }
      }

      const linkToken = setSyntheticLinkOrigin({
        type: 'link',
        loading: false,
        href,
        title,
        text,
        children: [
          {
            type: 'text',
            content: text,
            raw: text,
          },
        ],
        raw: String(`[${text}](${href})`),
      }, curToken.markup ? getSyntheticLinkOrigin(curToken.markup) : 'explicit')
      replacerTokens.push(linkToken)
      if (emphasisMatch) {
        const type = emphasisMatch[1].length
        pushEmClose(replacerTokens, type)
      }
      tokens.splice(i - deleteCount, count, ...replacerTokens)
      i -= (replacerTokens.length + 1)
      continue
    }
    else if (curToken.content?.startsWith('](') && tokens[i - 1].markup?.includes('*') && tokens[i - 4]?.type === 'text' && tokens[i - 4].content?.endsWith('[')) {
      const type = tokens[i - 1].markup!.length
      const replacerTokens = []
      const beforeText = tokens[i - 4].content!.slice(0, tokens[i - 4].content!.length - type)
      if (beforeText)
        replacerTokens.push(textToken(beforeText))
      pushEmOpen(replacerTokens, type)
      const text = tokens[i - 2].content || ''
      let href = curToken.content!.slice(2)
      let loading = true
      if (tokens[i + 1]?.type === 'text') {
        const m = (tokens[i + 1]?.content ?? '').indexOf(')')
        loading = m === -1
        if (m === -1) {
          href += (tokens[i + 1]?.content?.slice(0, m) || '')
          tokens[i + 1].content = ''
        }
      }
      replacerTokens.push(createLinkToken(text, href, loading))
      pushEmClose(replacerTokens, type)
      if (tokens[i + 1]?.type === 'text') {
        const afterText = tokens[i + 1].content?.replace(/^\)\**/, '')
        if (afterText)
          replacerTokens.push(textToken(afterText))
        tokens.splice(i - 4, 8, ...replacerTokens)
      }
      else if (tokens[i + 1]?.type === 'link_open') {
        // 特殊情况其实要把href也处理，这里可以直接跳过
        tokens.splice(i - 4, 10, ...replacerTokens)
      }
      else {
        tokens.splice(i - 4, 7, ...replacerTokens)
      }
      i -= (replacerTokens.length + 1)
      continue
    }
    else if (curToken.content?.startsWith('](') && tokens[i - 1].type === 'strong_close' && tokens[i - 4]?.type === 'text' && tokens[i - 4]?.content?.includes('**[')) {
      // 此时的场景是 link 被 strong 包裹，link 中又包含了强调符号
      const replacerTokens = []
      const beforeText = tokens[i - 4].content!.split('**[')[0]
      if (beforeText)
        replacerTokens.push(textToken(beforeText))
      pushEmOpen(replacerTokens, 2)
      const text = tokens[i - 2].content || ''
      let href = curToken.content!.slice(2)
      let loading = true
      if (tokens[i + 1]?.type === 'text') {
        const m = (tokens[i + 1]?.content ?? '').indexOf(')')
        loading = m === -1
        if (m === -1) {
          href += (tokens[i + 1]?.content?.slice(0, m) || '')
          tokens[i + 1].content = ''
        }
      }
      replacerTokens.push(createLinkToken(text, href, loading))
      pushEmClose(replacerTokens, 2)
      if (tokens[i + 1]?.type === 'text') {
        const afterText = tokens[i + 1].content?.replace(/^\)\**/, '')
        if (afterText)
          replacerTokens.push(textToken(afterText))
        tokens.splice(i - 4, 8, ...replacerTokens)
      }
      else if (tokens[i + 1]?.type === 'link_open') {
        // 特殊情况其实要把href也处理，这里可以直接跳过
        tokens.splice(i - 4, 10, ...replacerTokens)
      }
      else {
        tokens.splice(i - 4, 7, ...replacerTokens)
      }
      i -= (replacerTokens.length + 1)
      continue
    }
    else if (curToken.type === 'strong_close' && tokens[i + 1]?.type === 'text' && tokens[i + 1].content?.includes('](') && tokens[i - 1].type === 'text' && /\[.*$/.test(tokens[i - 1].content || '')) {
      const replacerTokens = []
      const [beforeText, afterText] = tokens[i - 1].content?.split('[') || ['', '']
      if (beforeText)
        replacerTokens.push(textToken(beforeText))
      pushEmOpen(replacerTokens, 2)
      let [text, href] = tokens[i + 1].content!.split('](')
      text = afterText + text
      let deleteCount = 4
      if (tokens[i + 2]?.type === 'link_open') {
        const _href = tokens[i + 2].attrs?.find(a => a[0] === 'href')?.[1]
        if (tokens[i + 5]?.type === 'text' && tokens[i + 5].content === '.') {
          href = (_href || href) + tokens[i + 5].content
          tokens[i + 5].content = ''
        }
        else {
          href = _href || href
        }

        deleteCount += 3
      }
      let loading = true
      if (curToken.nesting === -1) {
        // 嵌套 strong_close，需要去掉尾部的 **
        text = text.replace(/\*+$/, '')
      }
      if (tokens[i + 2]?.type === 'text') {
        const m = (tokens[i + 2]?.content ?? '').indexOf(')')
        loading = m === -1
        if (m === -1) {
          href += (tokens[i + 2]?.content?.slice(0, m) || '')
          tokens[i + 2].content = ''
        }
      }
      replacerTokens.push(createLinkToken(text, href, loading))
      pushEmClose(replacerTokens, 2)
      tokens.splice(i - 2, deleteCount, ...replacerTokens)
    }
    // 处理强调 + 链接拆分：首个 text 含前导星号与 '['，后续出现独立的 "]("、link_open、href、link_close、")"、strong_close。
    // 期望合并为：strong_open + 复合 link(label 尾部补回星号) + strong_close。
    if (
      curToken.type === 'text'
      && tokens[i + 1]?.type === 'strong_open'
      && tokens[i + 2]?.type === 'text' && tokens[i + 2].content === ']('
      && tokens[i + 3]?.type === 'link_open'
      && tokens[i + 5]?.type === 'link_close'
      && tokens[i + 6]?.type === 'text' && tokens[i + 6].content === ')'
      && tokens[i + 7]?.type === 'strong_close'
      && /^\*+\[[^\]]*$/.test(curToken.content || '')
    ) {
      const contentVal = curToken.content || ''
      const startMatch = contentVal.match(/^(\*+)\[(.*)$/)
      if (startMatch) {
        const innerLabel = startMatch[2] || ''
        // 将前导星号数量追加到标签末尾
        const finalLabel = innerLabel + startMatch[1]
        // 获取 href：优先使用 link_open 的属性，若为空则回退到后续文本 token 内容
        let href = tokens[i + 3]?.attrs?.find(a => a[0] === 'href')?.[1] || ''
        if (!href && tokens[i + 4]?.type === 'text') {
          href = tokens[i + 4].content || ''
        }
        const out: MarkdownToken[] = []
        pushEmOpen(out, 2)
        out.push(createLinkToken(finalLabel, href, false))
        pushEmClose(out, 2)
        tokens.splice(i, 9, ...out)
        i -= (out.length - 1)
        continue
      }
    }
  }

  if (hasInlineCode)
    return tokens

  // Post-pass: linkify-it strips trailing ASCII punctuation like `!`, but in some URLs
  // it's meaningful (e.g. `?q=!`, `#!`). Merge a standalone leading `!` text token
  // back into the preceding autolink/linkify link when it ends with `=` or `#`.
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i] as SyntheticLinkToken
    const next = tokens[i + 1]
    if (t?.type !== 'link' || next?.type !== 'text' || typeof next.content !== 'string')
      continue
    if (!next.content.startsWith('!'))
      continue
    const href = String(t.href ?? '')
    const text = String(t.text ?? '')
    // Only merge for bare URLs (where visible text equals href) to avoid
    // changing explicit Markdown links like `[label](https://a/#)!`.
    if (text !== href)
      continue
    if (!href.endsWith('=') && !href.endsWith('#'))
      continue

    appendToLinkToken(t, '!')
    const rest = next.content.slice(1)
    if (rest) {
      next.content = rest
      next.raw = rest
    }
    else {
      tokens.splice(i + 1, 1)
    }
  }

  return tokens
}
