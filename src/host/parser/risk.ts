import type { RiskAssessment } from '../../shared/types.ts'
import { parseExplain, sqlKeywordView, stripComments } from './sql-lex.ts'
import { pgAssessRisk } from './pg-ast.ts'
import { t } from '../i18n.ts'

export { stripComments } from './sql-lex.ts'

const WRITE_CTE_VERB = /\b(INSERT|UPDATE|DELETE|MERGE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL)\b/

/** 语句风险分级：用于高危确认闸门与审计级别 */
export function assessRisk(statement: string, dialect = 'MySQL'): RiskAssessment {
  // PostgreSQL-protocol family: official-parser AST verdict first; lexical guard handles unparsable SQL.
  const pgLike = dialect === 'PostgreSQL' || dialect === 'Kingbase' || dialect === 'openGauss'
  if (pgLike) {
    const ast = pgAssessRisk(statement)
    if (ast) return ast
  }
  const sql = stripComments(statement, dialect).replace(/;+\s*$/, '')
  const upper = sqlKeywordView(sql, dialect).toUpperCase().trim()

  if (dialect === 'Redis') {
    const cmd = upper.split(/\s+/)[0] ?? ''
    if (/^(FLUSHALL|FLUSHDB|SCRIPT\s+FLUSH)\b/.test(upper)) {
      return { level: 'high', reason: t('risk.redisFlush') }
    }
    if (cmd === 'EVAL' || cmd === 'EVALSHA') {
      return { level: 'high', reason: t('risk.redisEval') }
    }
    if (/^(DEL|UNLINK|RENAME|RESTORE|EXPIRE|PEXPIRE)\b/.test(upper)) {
      return { level: 'high', reason: t('risk.redisWrite') }
    }
    return { level: 'low', reason: t('risk.redisRead') }
  }

  // EXPLAIN ANALYZE actually executes the inner statement (including DML).
  const explain = parseExplain(sql, dialect)
  if (explain?.analyze) return assessRisk(explain.inner, dialect)
  if (explain) return { level: 'low', reason: t('risk.read') }

  // Oracle-family (Dameng included) anonymous / declaration PL/SQL blocks can run arbitrary DML, DDL or OS calls.
  if ((dialect === 'Oracle' || dialect === 'Dameng' || dialect === 'dm' || dialect === 'dm8') && /^(BEGIN|DECLARE)\b/.test(upper)) {
    return { level: 'high', reason: t('risk.plsqlBlock') }
  }
  // PostgreSQL-family DO blocks / Kingbase / openGauss Oracle-compatible anonymous blocks can run arbitrary code.
  if (pgLike && /^DO\b/.test(upper)) {
    return { level: 'high', reason: t('risk.doBlock') }
  }
  if (pgLike && /^(BEGIN|DECLARE)\b[\s\S]*\bEND$/.test(upper)) {
    return { level: 'high', reason: t('risk.plsqlBlock') }
  }
  // CALL / SQL Server EXEC run stored procedures or dynamic SQL with arbitrary side effects.
  if (/^CALL\b/.test(upper) || (dialect === 'SQL Server' && /^(EXEC|EXECUTE)\b/.test(upper))) {
    return { level: 'high', reason: t('risk.call') }
  }
  // Explicit transaction control statements are low risk (anonymous blocks were handled above).
  if (/^(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE(?:\s+SAVEPOINT)?)\b/.test(upper)) {
    return { level: 'low', reason: t('risk.transaction') }
  }
  // SQL Server / PostgreSQL-family SELECT ... INTO <table> creates and populates a new table.
  if ((dialect === 'SQL Server' || pgLike) && /^SELECT\b/.test(upper) && /\bINTO\b/.test(upper)) {
    return { level: 'high', reason: t('risk.selectInto') }
  }
  // DB2 EXPORT / IMPORT / LOAD read or write server-side files / bulk-load rows.
  if (dialect === 'DB2' && /^(EXPORT|IMPORT|LOAD)\b/.test(upper)) {
    return { level: 'high', reason: t('risk.db2FileOp') }
  }

  if (/^\s*WITH\b/.test(upper) && WRITE_CTE_VERB.test(upper)) {
    return { level: 'high', reason: t('risk.writableCte') }
  }
  if (/^\s*SELECT\b/.test(upper) && /\bINTO\s+(OUTFILE|DUMPFILE)\b/.test(upper)) {
    return { level: 'high', reason: t('risk.intoOutfile') }
  }
  if (/^\s*(DROP|TRUNCATE|ALTER|GRANT|REVOKE|RENAME)\b/.test(upper)) {
    return { level: 'high', reason: t('risk.ddl') }
  }
  if (/^\s*(UPDATE|DELETE)\b/.test(upper)) {
    if (!/\bWHERE\b/.test(upper)) {
      return { level: 'high', reason: t('risk.noWhere') }
    }
    return { level: 'medium', reason: t('risk.dml') }
  }
  const writeVerbs = dialect === 'SQL Server'
    ? /^\s*(?:INSERT|REPLACE|MERGE|CALL|SET|CREATE|EXEC|EXECUTE)\b/
    : /^\s*(?:INSERT|REPLACE|MERGE|CALL|SET|CREATE)\b/
  if (writeVerbs.test(upper)) {
    return { level: 'medium', reason: t('risk.write') }
  }
  if (/^\s*(SELECT|EXPLAIN|SHOW|DESCRIBE|DESC|WITH|USE|PRAGMA|VALUES|TABLE)\b/.test(upper)) {
    return { level: 'low', reason: t('risk.read') }
  }
  return { level: 'medium', reason: t('risk.unknown') }
}
