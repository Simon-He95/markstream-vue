// Tag names are interpolated into RegExp source all over the HTML pipeline, and
// some of those sites run once per html block (or per token inside the block),
// so the common case - a real tag name with no metacharacters - must not
// allocate. `escapeTagForRegExp` is called with author-controlled text as well
// (a tag-like run in an `html_block`), which is why escaping cannot be skipped
// entirely.
const REGEXP_METACHARACTER_RE = /[.*+?^${}()|[\]\\]/
// Derived from the same source so the check and the replacement cannot drift.
const REGEXP_METACHARACTER_ESCAPE_RE = new RegExp(REGEXP_METACHARACTER_RE.source, 'g')

export function escapeTagForRegExp(tag: string) {
  if (!REGEXP_METACHARACTER_RE.test(tag))
    return tag
  return tag.replace(REGEXP_METACHARACTER_ESCAPE_RE, '\\$&')
}

export function findTagCloseIndexOutsideQuotes(input: string, start = 0) {
  let inSingle = false
  let inDouble = false

  for (let i = start; i < input.length; i++) {
    const ch = input[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (!inDouble && ch === '\'') {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble && ch === '>')
      return i
  }

  return -1
}

export function parseTagAttrs(openTag: string): [string, string][] {
  const attrs: [string, string][] = []
  const attrRegex = /\s([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  let match

  while ((match = attrRegex.exec(openTag)) !== null) {
    const attrName = match[1]
    if (!attrName)
      continue
    const attrValue = match[2] || match[3] || match[4] || ''
    attrs.push([attrName, attrValue])
  }

  return attrs
}
