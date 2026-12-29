import { SQL_IDENT } from '../drivers/ident.ts'
const IDENT = SQL_IDENT

function unquote(name: string): string {
  if (name.startsWith('[') && name.endsWith(']')) return name.slice(1, -1)
  return name.replace(/^["`]|["`]$/g, '')
}

function isIdent(name: string): boolean {
  return IDENT.test(unquote(name))
}

function isQualifiedWildcard(token: string): boolean {
  return token.endsWith('.*') && isIdent(token.slice(0, -2))
}

function splitTopLevelComma(sql: string): string[] {
  const out: string[] = []
  let buf = ''
  let quote = ''
  let depth = 0
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (quote) {
      buf += ch
      if (ch === '\\') { if (i + 1 < sql.length) buf += sql[++i]; continue }
      if (ch === quote) {
        if (sql[i + 1] === quote) { buf += sql[++i]; continue }
        quote = ''
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; buf += ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === ',' && depth === 0) { out.push(buf); buf = ''; continue }
    buf += ch
  }
  if (buf.trim()) out.push(buf)
  return out
}

export interface EditableTarget {
  schema: string
  table: string
}

/**
 * 仅将「单表简单 SELECT」标记为可编辑；JOIN / 聚合 / 子查询 / DISTINCT / 别名列等
 * 无法与底层表行一一映射，一律不开放行编辑。
 */
export function detectEditableSelect(sql: string, defaultSchema = 'public'): EditableTarget | undefined {
  const text = sql.trim().replace(/;+\s*$/, '')
  const m = text.match(/^SELECT\s+([\s\S]+?)\s+FROM\s+([\s\S]+)$/i)
  if (!m) return undefined
  if (/\b(JOIN|UNION|GROUP\s+BY|HAVING|DISTINCT|WITH|INTO|OVER|LATERAL|WINDOW)\b/i.test(text)) return undefined
  const [, selectPart, fromPart] = m
  if (/\b(COUNT|SUM|AVG|MIN|MAX|ARRAY_AGG|STRING_AGG|JSON_AGG|GROUP_CONCAT|CASE|COALESCE|CAST|CONCAT|ROW_NUMBER|RANK)\s*\(/i.test(selectPart)) return undefined
  if (fromPart.includes('(') || splitTopLevelComma(fromPart).length > 1) return undefined

  for (const token of splitTopLevelComma(selectPart)) {
    const t = token.trim()
    if (t === '*') continue
    if (isQualifiedWildcard(t)) continue
    if (!isIdent(t)) return undefined
  }

  const head = fromPart.split(/\b(?:WHERE|ORDER\s+BY|LIMIT|OFFSET|FETCH|FOR)\b/i)[0].trim()
  const parts = head.split(/\s+/)
  if (!parts.length || parts.length > 3) return undefined
  const target = parts[0]
  if (parts.length === 3 && !/^AS$/i.test(parts[1])) return undefined
  if (parts.length === 2 && /^AS$/i.test(parts[1])) return undefined
  const ref = target.split('.')
  if (ref.length === 1 && isIdent(ref[0])) return { schema: defaultSchema, table: unquote(ref[0]) }
  if (ref.length === 2 && isIdent(ref[0]) && isIdent(ref[1])) return { schema: unquote(ref[0]), table: unquote(ref[1]) }
  return undefined
}
