import type { Statement } from '../../shared/types.ts'
import {
  matchDollarQuoteTag,
  scanOracleQQuote,
  sqlLexProfile,
} from './sql-lex.ts'

function lineAt(sql: string, offset: number): number {
  let n = 1
  const end = Math.max(0, Math.min(offset, sql.length))
  for (let i = 0; i < end; i++) if (sql[i] === '\n') n++
  return n
}

const PLSQL_BLOCK_START = /^(?:DECLARE\b|BEGIN\b|CREATE\s+(?:OR\s+REPLACE\s+)?(?:EDITIONABLE\s+|NONEDITIONABLE\s+)?(?:PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE|LIBRARY)\b)/i

/** Kingbase / openGauss Oracle-compatible anonymous block start (excluding plain transactions / cursors). */
function startsPgPlsqlBlock(buf: string): boolean {
  const t = buf.trimStart()
  if (/^BEGIN\b/i.test(t)) {
    return !/^BEGIN\s*(?:;|$|WORK\b|TRANSACTION\b|ISOLATION\b|READ\b|DEFERRABLE\b|NOT\s+DEFERRABLE\b)/i.test(t)
  }
  if (/^DECLARE\b/i.test(t)) {
    return !/^DECLARE\b[\s\S]*\bCURSOR\b/i.test(t) || /\bBEGIN\b/i.test(t)
  }
  return false
}

function endsPgPlsqlBlock(buf: string): boolean {
  const m = /\bEND(?:\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;?\s*$/i.exec(buf)
  if (!m) return false
  const word = (m[1] ?? '').toUpperCase()
  return !['IF', 'LOOP', 'CASE', 'WHILE', 'REPEAT'].includes(word)
}

/**
 * 方言感知语句切分：跳过注释、字符串、MySQL DELIMITER、PostgreSQL $$ 函数体、
 * Oracle q'[...]' 字面量与 PL/SQL `/` 块结束符、SQL Server GO 批分隔符。
 */
export function splitStatements(sql: string, dialect = 'MySQL'): Statement[] {
  const prof = sqlLexProfile(dialect)
  if (dialect === 'Redis') {
    return sql.split('\n')
      .map((text, idx) => ({ text: text.trim(), startLine: idx + 1, endLine: idx + 1, dialect }))
      .filter(s => s.text.length > 0 && !s.text.startsWith('#'))
  }

  const out: Statement[] = []
  let buf = ''
  let bufStart = 0
  let delimiter = ';'
  let i = 0

  const consume = (text: string, from: number) => {
    if (!buf) bufStart = from
    buf += text
  }
  /** 跳过注释时丢弃此前仅含空白的缓冲，避免行号被跨过的注释带偏 */
  const skipTo = (to: number) => {
    i = to
    if (!buf.trim()) { buf = ''; bufStart = to }
  }
  const flush = (at: number) => {
    const text = buf.trim()
    if (text) {
      const lead = buf.length - buf.trimStart().length
      const startOff = bufStart + lead
      const endOff = startOff + text.length - 1
      out.push({ text, startLine: lineAt(sql, startOff), endLine: lineAt(sql, endOff), dialect })
    }
    buf = ''
    bufStart = at
  }

  while (i < sql.length) {
    const rest = sql.slice(i)
    const ch = sql[i]
    const atLineStart = i === 0 || sql[i - 1] === '\n'

    if (prof.mysql) {
      const delimMatch = rest.match(/^DELIMITER\s+(\S+)[ \t]*\r?\n?/i)
      if (delimMatch && buf.trim() === '') {
        delimiter = delimMatch[1]
        flush(i)
        i += delimMatch[0].length
        continue
      }
    }

    // SQL Server batch separator: a line that contains only GO (optionally with a repeat count).
    if (prof.sqlServer && atLineStart) {
      const go = rest.match(/^[ \t]*GO(?:[ \t]+\d+)?[ \t]*(?:\r?\n|$)/i)
      if (go) {
        flush(i)
        i += go[0].length
        continue
      }
    }

    // Oracle SQL*Plus block terminator: a line that contains only `/`.
    if ((prof.oracle || prof.plsqlBlocks) && atLineStart) {
      const slash = rest.match(/^[ \t]*\/[ \t]*(?:\r?\n|$)/)
      if (slash) {
        flush(i)
        i += slash[0].length
        continue
      }
    }

    if (rest.startsWith('--') && (!prof.dashNeedsSpace || rest.length === 2 || /[\s\r\n]/.test(rest[2]))) {
      const end = sql.indexOf('\n', i)
      skipTo(end < 0 ? sql.length : end)
      continue
    }
    if (prof.hashComments && ch === '#') {
      const end = sql.indexOf('\n', i)
      skipTo(end < 0 ? sql.length : end)
      continue
    }
    if (rest.startsWith('/*')) {
      if (prof.nestedBlockComments) {
        let depth = 1
        let j = i + 2
        while (j < sql.length && depth > 0) {
          if (sql.startsWith('/*', j)) { depth++; j += 2 }
          else if (sql.startsWith('*/', j)) { depth--; j += 2 }
          else j++
        }
        skipTo(j)
      } else {
        const end = sql.indexOf('*/', i + 2)
        skipTo(end < 0 ? sql.length : end + 2)
      }
      continue
    }
    if (prof.dollarQuotes) {
      const tag = matchDollarQuoteTag(rest)
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length)
        const j = end < 0 ? sql.length : end + tag.length
        consume(sql.slice(i, j), i)
        i = j
        continue
      }
    }
    if (prof.qQuotes && /^[nN]?[qQ]'/.test(rest)) {
      const j = scanOracleQQuote(sql, i)
      if (j > i) {
        consume(sql.slice(i, j), i)
        i = j
        continue
      }
    }
    if (prof.bracketIdents && ch === '[') {
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === ']') {
          if (sql[j + 1] === ']') { j += 2; continue }
          j++
          break
        }
        j++
      }
      const end = Math.min(j, sql.length)
      consume(sql.slice(i, end), i)
      i = end
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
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
      const end = Math.min(j, sql.length)
      consume(sql.slice(i, end), i)
      i = end
      continue
    }
    if (rest.startsWith(delimiter)) {
      // Oracle PL/SQL blocks contain internal semicolons and end with a standalone `/`.
      if (prof.oracle && delimiter === ';' && PLSQL_BLOCK_START.test(buf.trimStart())) {
        consume(delimiter, i)
        i += delimiter.length
        continue
      }
      // Kingbase / openGauss anonymous blocks: keep internal semicolons, stop at the block's END;
      if (prof.plsqlBlocks && delimiter === ';' && startsPgPlsqlBlock(buf) && !endsPgPlsqlBlock(buf)) {
        consume(delimiter, i)
        i += delimiter.length
        continue
      }
      if (prof.plsqlBlocks && delimiter === ';' && startsPgPlsqlBlock(buf) && endsPgPlsqlBlock(buf)) {
        consume(delimiter, i)
        i += delimiter.length
        flush(i)
        continue
      }
      flush(i)
      i += delimiter.length
      continue
    }
    consume(ch, i)
    i++
  }
  flush(sql.length)
  return out
}
