import { scanSql, sqlKeywordView } from '../parser/sql-lex.ts'
import { pgRowLimitDecision } from '../parser/pg-ast.ts'

const READ_VERB = /^\s*(SELECT|WITH|VALUES|TABLE)\b/i
const SQL_SELECT_WITH = /^\s*(SELECT|WITH)\b/i
const NO_LIMIT = /\bLIMIT\s+\d+|\bFETCH\s+(FIRST|NEXT)\b|\bINTO\s+(OUTFILE|DUMPFILE)\b|\bFOR\s+UPDATE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i
const WRITE_CTE_VERB = /\b(INSERT|UPDATE|DELETE|MERGE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL)\b/i

/**
 * Strips only trailing comments / whitespace / semicolons using lexical segments,
 * never touching a comment marker that lives inside a string literal.
 */
function trimTrailingNoise(sql: string, end: number, dialect: string): number {
  const segs = scanSql(sql, dialect)
  for (let k = segs.length - 1; k >= 0; k--) {
    const seg = segs[k]
    if (seg.start >= end) continue
    if (seg.kind === 'comment') { end = seg.start; continue }
    if (seg.kind === 'code') {
      const trimmed = seg.text.slice(0, end - seg.start).replace(/[\s;]+$/, '')
      if (!trimmed) { end = seg.start; continue }
      return seg.start + trimmed.length
    }
    // A string literal or quoted identifier is real statement content.
    break
  }
  return end
}

/** Walk the comment/string-blanked keyword view, invoking `visit` for identifiers at paren depth 0. */
function forEachTopLevelWord(view: string, visit: (word: string, start: number, end: number) => boolean | void): void {
  let depth = 0
  for (let i = 0; i < view.length; i++) {
    const ch = view[i]
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth !== 0 || !/[A-Za-z_]/.test(ch)) continue
    let j = i
    while (j < view.length && /[A-Za-z0-9_$]/.test(view[j])) j++
    if (visit(view.slice(i, j).toUpperCase(), i, j) === false) return
    i = j - 1
  }
}

function hasTopLevelWord(view: string, from: number, word: string): boolean {
  let found = false
  let depth = 0
  for (let i = from; i < view.length; i++) {
    const ch = view[i]
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth !== 0 || !/[A-Za-z_]/.test(ch)) continue
    let j = i
    while (j < view.length && /[A-Za-z0-9_$]/.test(view[j])) j++
    if (view.slice(i, j).toUpperCase() === word) { found = true; break }
    i = j - 1
  }
  return found
}

/**
 * SQL Server has no trailing LIMIT; inject `TOP (cap)` right after the top-level
 * `SELECT [DISTINCT|ALL]` while leaving statements whose semantics would change
 * (SELECT ... INTO, OFFSET/FETCH, existing TOP) untouched.
 */
function sqlServerTopLimit(prefix: string, cap: number): string | undefined {
  const view = sqlKeywordView(prefix, 'SQL Server')
  if (!SQL_SELECT_WITH.test(view)) return undefined
  let selectAt = -1
  forEachTopLevelWord(view, (word, start) => {
    if (word === 'SELECT') { selectAt = start; return false }
    return undefined
  })
  if (selectAt < 0) return undefined
  if (hasTopLevelWord(view, selectAt + 6, 'INTO')) return undefined
  if (hasTopLevelWord(view, selectAt + 6, 'OFFSET')) return undefined
  if (/\bFETCH\s+(FIRST|NEXT)\b/i.test(view)) return undefined
  let pos = selectAt + 6
  const skipWs = () => { while (pos < view.length && /\s/.test(view[pos])) pos++ }
  skipWs()
  if (/^TOP\b/i.test(view.slice(pos))) return undefined
  const mod = /^(DISTINCT|ALL)\b/i.exec(view.slice(pos))
  if (mod) {
    pos += mod[0].length
    skipWs()
  }
  return `${prefix.slice(0, pos)}TOP (${cap}) ${prefix.slice(pos)}`
}

/** Locate the start (including leading whitespace) of a trailing DB2 isolation / lock / optimize clause. */
function db2TailStart(view: string): number | undefined {
  let tail: number | undefined
  let depth = 0
  for (let i = 0; i < view.length; i++) {
    const ch = view[i]
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth !== 0) continue
    const rest = view.slice(i).toUpperCase()
    const m = /^(WITH\s+(?:UR|CS|RS|RR)|FOR\s+(?:UPDATE|READ\s+ONLY)|OPTIMIZE\s+FOR)\b(?!\s+AS\b)/.exec(rest)
    if (m && (i === 0 || !/[A-Za-z0-9_$]/.test(view[i - 1]))) {
      let start = i
      while (start > 0 && /\s/.test(view[start - 1])) start--
      if (tail === undefined || start < tail) tail = start
      i += m[0].length - 1
    }
  }
  return tail
}

/**
 * Push a hard row cap into SQL so the database never streams an unbounded result set.
 * PostgreSQL decisions come from the official parser AST; Oracle / DB2 use
 * `FETCH FIRST n ROWS ONLY`; SQL Server injects `TOP (n)`; MySQL / OceanBase
 * (`LIMIT`) and unparsable SQL fall back to the string-aware lexical heuristic.
 */
export function applyRowLimit(sql: string, maxRows: number, dialect = 'MySQL'): string {
  const cap = Math.max(1, maxRows) + 1
  if (dialect === 'PostgreSQL' || dialect === 'Kingbase' || dialect === 'openGauss') {
    const verdict = pgRowLimitDecision(sql)
    if (verdict === 'skip') return sql
    if (verdict === 'append') {
      return `${sql.slice(0, trimTrailingNoise(sql, sql.length, dialect))} LIMIT ${cap}`
    }
  }
  const end = trimTrailingNoise(sql, sql.length, dialect)
  const prefix = sql.slice(0, end)
  const view = sqlKeywordView(prefix, dialect)

  if (dialect === 'SQL Server' || dialect === 'MSSQL') {
    const limited = sqlServerTopLimit(prefix, cap)
    return limited ?? sql
  }

  if (dialect === 'Oracle' || dialect === 'Dameng' || dialect === 'DB2') {
    if (!SQL_SELECT_WITH.test(view)) return sql
    // DB2 allows FETCH FIRST before FOR UPDATE; Oracle forbids the combination, so skip there.
    const noLimit = dialect === 'DB2'
      ? /\bLIMIT\s+\d+|\bFETCH\s+(FIRST|NEXT)\b|\bINTO\s+(OUTFILE|DUMPFILE)\b/i
      : NO_LIMIT
    if (noLimit.test(view)) return sql
    if (/^\s*WITH\b/i.test(view) && WRITE_CTE_VERB.test(view)) return sql
    let insertAt = end
    if (dialect === 'DB2') {
      const tail = db2TailStart(view)
      if (tail !== undefined) insertAt = tail
    }
    const base = prefix.slice(0, insertAt)
    const suffix = prefix.slice(insertAt)
    return `${base} FETCH FIRST ${cap} ROWS ONLY${suffix}`
  }

  if (!READ_VERB.test(view)) return sql
  if (NO_LIMIT.test(view)) return sql
  if (/^\s*WITH\b/i.test(view) && WRITE_CTE_VERB.test(view)) return sql
  return `${prefix} LIMIT ${cap}`
}
