import { parseExplain, sqlKeywordView } from './sql-lex.ts'
import { pgIsReadOnly } from './pg-ast.ts'

/** Redis commands that cannot mutate keys or server state. */
const REDIS_READ_COMMANDS = new Set([
  'PING', 'ECHO', 'INFO', 'TIME', 'DBSIZE', 'GET', 'MGET', 'STRLEN', 'GETRANGE',
  'EXISTS', 'TYPE', 'TTL', 'PTTL', 'EXPIRETIME', 'PEXPIRETIME', 'KEYS', 'SCAN',
  'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HSTRLEN', 'HSCAN',
  'LINDEX', 'LRANGE', 'LLEN', 'SMEMBERS', 'SCARD', 'SISMEMBER', 'SSCAN',
  'ZRANGE', 'ZREVRANGE', 'ZRANGEBYSCORE', 'ZREVRANGEBYSCORE', 'ZCARD', 'ZSCORE',
  'ZCOUNT', 'ZLEXCOUNT', 'ZSCAN', 'OBJECT', 'DUMP',
])

/**
 * Per-statement read-only check used by read-only groups.
 * Must be called on each split statement, never on the whole script, otherwise
 * `SELECT 1; DROP TABLE t` would be treated as read-only.
 */
export function isReadOnlyStatement(statement: string, dialect = 'MySQL'): boolean {
  // PostgreSQL-protocol family: official-parser AST verdict first; lexical guard handles unparsable SQL.
  const pgLike = dialect === 'PostgreSQL' || dialect === 'Kingbase' || dialect === 'openGauss'
  if (pgLike) {
    const ast = pgIsReadOnly(statement)
    if (ast !== undefined) return ast
  }
  const sql = sqlKeywordView(statement, dialect).replace(/;+\s*$/, '').trim()
  if (!sql) return true
  const upper = sql.toUpperCase()

  if (dialect === 'Redis') {
    const cmd = upper.split(/\s+/)[0]
    return REDIS_READ_COMMANDS.has(cmd)
  }

  // SELECT with file write or row locks is not strictly read-only.
  if (/\bINTO\s+(OUTFILE|DUMPFILE)\b|\bFOR\s+UPDATE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/.test(upper)) {
    return false
  }
  // SQL Server / PostgreSQL-family SELECT ... INTO creates a table; never a pure read.
  if ((dialect === 'SQL Server' || pgLike) && /^SELECT\b/.test(upper) && /\bINTO\b/.test(upper)) {
    return false
  }
  const explain = parseExplain(statement, dialect)
  if (explain) {
    // EXPLAIN ANALYZE executes its inner statement; read-only groups never allow it.
    if (explain.analyze) return false
    return isReadOnlyStatement(explain.inner, dialect)
  }
  // SQL Server EXEC / EXECUTE can run dynamic SQL or procedures with side effects.
  if (dialect === 'SQL Server' && /^(EXEC|EXECUTE)\b/.test(upper)) return false
  // CALL / DO / anonymous blocks are never read-only.
  if (/^CALL\b/.test(upper)) return false
  if (pgLike && /^DO\b/.test(upper)) return false
  if (pgLike && /^(BEGIN|DECLARE)\b[\s\S]*\bEND$/.test(upper)) return false
  // Oracle-family PL/SQL blocks and DB2 file utilities are never read-only.
  if ((dialect === 'Oracle' || dialect === 'Dameng' || dialect === 'dm' || dialect === 'dm8') && /^(BEGIN|DECLARE)\b/.test(upper)) return false
  if (dialect === 'DB2' && /^(EXPORT|IMPORT|LOAD)\b/.test(upper)) return false
  if (/^(SELECT|VALUES|TABLE|SHOW|DESCRIBE|DESC|USE|PRAGMA)\b/.test(upper)) {
    return true
  }
  if (/^WITH\b/.test(upper)) {
    // A CTE can precede INSERT / UPDATE / DELETE / MERGE (PostgreSQL, MySQL 8+, SQL Server).
    if (/\)\s*(INSERT|UPDATE|DELETE|MERGE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL)\b/.test(upper)) {
      return false
    }
    return /\b(SELECT|VALUES|TABLE)\b/.test(upper)
  }
  return false
}
