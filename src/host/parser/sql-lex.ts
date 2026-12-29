export type SqlSegmentKind = 'code' | 'string' | 'ident' | 'comment'

export interface SqlSegment {
  text: string
  kind: SqlSegmentKind
  start: number
  end: number
}

export interface SqlLexProfile {
  mysql: boolean
  postgres: boolean
  oracle: boolean
  sqlServer: boolean
  db2: boolean
  /** backslash escapes inside string literals (MySQL family) */
  backslashEscapes: boolean
  /** `#` starts a line comment (MySQL family; SQL Server uses `#temporary` tables) */
  hashComments: boolean
  /** PostgreSQL dollar-quoted strings ($tag$...$tag$) */
  dollarQuotes: boolean
  /** SQL Server [bracketed] identifiers */
  bracketIdents: boolean
  /** T-SQL block comments may nest */
  nestedBlockComments: boolean
  /** Oracle alternative quoting q'[...]' */
  qQuotes: boolean
  /** MySQL requires whitespace after `--` to start a comment */
  dashNeedsSpace: boolean
  /** Kingbase / openGauss Oracle-compatible anonymous PL/SQL blocks (BEGIN ... END;) */
  plsqlBlocks: boolean
}

/** Dialect lexical profile shared by the lexer, splitter and security guards. */
export function sqlLexProfile(dialect = 'MySQL'): SqlLexProfile {
  const d = dialect.toLowerCase()
  const oracle = d.includes('oracle') || d.includes('plsql') || d.includes('dameng') || d === 'dm' || d === 'dm8'
  const postgres = d.includes('postgres') || d.includes('kingbase') || d.includes('opengauss') || d.includes('gaussdb')
  const sqlServer = d.includes('sql server') || d.includes('sqlserver') || d.includes('mssql') || d.includes('transact')
  const mysql = !oracle && (d.includes('mysql') || d.includes('mariadb') || d.includes('oceanbase') || d.includes('tidb') || d.includes('polardb') || d.includes('tdsql'))
  const db2 = d.includes('db2')
  return {
    mysql,
    postgres,
    oracle,
    sqlServer,
    db2,
    backslashEscapes: mysql,
    hashComments: mysql,
    dollarQuotes: postgres,
    bracketIdents: sqlServer,
    nestedBlockComments: sqlServer,
    qQuotes: oracle,
    dashNeedsSpace: mysql,
    plsqlBlocks: !oracle && (d.includes('kingbase') || d.includes('opengauss') || d.includes('gaussdb')),
  }
}

/** Match a PostgreSQL dollar-quote tag at the start of `rest` (e.g. `$$` or `$fn$`). */
export function matchDollarQuoteTag(rest: string): string | undefined {
  return /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(rest)?.[0]
}

/** End offset of an Oracle q-quoted literal starting at `i`, or -1 when malformed. */
export function scanOracleQQuote(sql: string, i: number): number {
  const m = /^[nN]?[qQ]'/.exec(sql.slice(i))
  if (!m) return -1
  const delim = sql[i + m[0].length]
  if (delim === undefined) return -1
  const pairs: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' }
  const close = pairs[delim] ?? delim
  const needle = `${close}'`
  const end = sql.indexOf(needle, i + m[0].length + 1)
  return end < 0 ? sql.length : end + needle.length
}

function endOfBlockComment(sql: string, i: number, nested: boolean): number {
  if (!nested) {
    const close = sql.indexOf('*/', i + 2)
    return close < 0 ? sql.length : close + 2
  }
  let depth = 1
  let j = i + 2
  while (j < sql.length && depth > 0) {
    if (sql.startsWith('/*', j)) { depth++; j += 2 }
    else if (sql.startsWith('*/', j)) { depth--; j += 2 }
    else j++
  }
  return j
}

/**
 * Lex SQL into code / string / quoted-identifier / comment segments.
 * Shared by read-only, risk and LIMIT guards so a string literal such as
 * `SELECT 'a -- b' INTO OUTFILE ...` can never be misread as code.
 */
export function scanSql(sql: string, dialect = 'MySQL'): SqlSegment[] {
  const prof = sqlLexProfile(dialect)
  const segs: SqlSegment[] = []
  let codeStart = 0
  let i = 0

  const pushCode = (until: number): void => {
    if (until > codeStart) {
      segs.push({ text: sql.slice(codeStart, until), kind: 'code', start: codeStart, end: until })
    }
  }

  while (i < sql.length) {
    const rest = sql.slice(i)
    const ch = sql[i]
    let kind: SqlSegmentKind | undefined
    let end = i

    if (rest.startsWith('--') && (!prof.dashNeedsSpace || rest.length === 2 || /[\s\r\n]/.test(rest[2]))) {
      const nl = sql.indexOf('\n', i)
      end = nl < 0 ? sql.length : nl
      kind = 'comment'
    } else if (prof.hashComments && ch === '#') {
      const nl = sql.indexOf('\n', i)
      end = nl < 0 ? sql.length : nl
      kind = 'comment'
    } else if (rest.startsWith('/*')) {
      end = endOfBlockComment(sql, i, prof.nestedBlockComments)
      kind = 'comment'
    } else if (prof.qQuotes && /^[nN]?[qQ]'/.test(rest)) {
      end = scanOracleQQuote(sql, i)
      if (end > i) kind = 'string'
    } else if (prof.dollarQuotes && matchDollarQuoteTag(rest)) {
      const tag = matchDollarQuoteTag(rest)!
      const close = sql.indexOf(tag, i + tag.length)
      end = close < 0 ? sql.length : close + tag.length
      kind = 'string'
    } else if (prof.bracketIdents && ch === '[') {
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === ']') {
          if (sql[j + 1] === ']') { j += 2; continue }
          j++
          break
        }
        j++
      }
      end = Math.min(j, sql.length)
      kind = 'ident'
    } else if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1
      while (j < sql.length) {
        if (prof.backslashEscapes && sql[j] === '\\') { j += 2; continue }
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) { j += 2; continue }
          j++
          break
        }
        j++
      }
      end = Math.min(j, sql.length)
      kind = ch === '`' || (ch === '"' && !prof.mysql) ? 'ident' : 'string'
    }

    if (!kind) { i++; continue }
    pushCode(i)
    segs.push({ text: sql.slice(i, end), kind, start: i, end })
    i = end
    codeStart = end
  }
  pushCode(sql.length)
  return segs
}

/** Removes comments while preserving string literals and quoted identifiers verbatim. */
export function stripComments(sql: string, dialect = 'MySQL'): string {
  return scanSql(sql, dialect).filter(s => s.kind !== 'comment').map(s => s.text).join('')
}

/**
 * Length-preserving keyword inspection view: comments and string/identifier
 * contents are blanked with spaces so keyword regexes only match real SQL code.
 */
export function sqlKeywordView(sql: string, dialect = 'MySQL'): string {
  return scanSql(sql, dialect).map(s => {
    if (s.kind === 'code') return s.text
    if (s.kind === 'comment') return s.text.replace(/[^\r\n]/g, ' ')
    if (s.text.length <= 2) return s.text
    return s.text[0] + ' '.repeat(s.text.length - 2) + s.text[s.text.length - 1]
  }).join('')
}

export interface ExplainInfo {
  inner: string
  analyze: boolean
}

/**
 * Unwraps `EXPLAIN [ANALYZE|VERBOSE|FORMAT=...|(opts)] <inner>` (MySQL / PostgreSQL)
 * and `EXPLAIN PLAN [SET ...] [INTO ...] FOR <inner>` (Oracle / DB2) so security
 * guards can inspect the statement that EXPLAIN ANALYZE will actually execute.
 */
export function parseExplain(sql: string, dialect = 'MySQL'): ExplainInfo | undefined {
  const view = sqlKeywordView(sql, dialect)

  // Oracle / DB2: EXPLAIN PLAN [SET ...] [INTO ...] FOR <stmt> never executes the inner statement.
  const plan = /^\s*EXPLAIN\s+(?:PLAN|ALL)\b/i.exec(view)
  if (plan) {
    const after = view.slice(plan[0].length)
    const forMatch = /\bFOR\b/i.exec(after)
    if (!forMatch) return undefined
    const pos = plan[0].length + forMatch.index + forMatch[0].length
    const inner = sql.slice(pos).replace(/;+\s*$/, '').trim()
    return inner ? { inner, analyze: false } : undefined
  }

  const m = /^\s*EXPLAIN\b/.exec(view)
  if (!m) return undefined
  let pos = m[0].length
  let analyze = false
  for (;;) {
    const opt = /^(\s*(?:\(([^)]*)\)|ANALYZE|VERBOSE|FORMAT\s*=\s*[A-Za-z_]+))(?=\s|$)/i.exec(view.slice(pos))
    if (!opt) break
    if (opt[2] !== undefined) {
      if (/\bANALYZE\b/i.test(opt[2])) analyze = true
    } else if (/^ANALYZE/i.test(opt[1].trim())) {
      analyze = true
    }
    pos += opt[0].length
  }
  const inner = sql.slice(pos).replace(/;+\s*$/, '').trim()
  if (!inner) return undefined
  return { inner, analyze }
}
