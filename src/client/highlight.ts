/** Lightweight, dependency-free SQL / Redis syntax highlighter for the database client editor. */
const SQL_KEYWORDS = new Set([
  'ADD', 'ALL', 'ALTER', 'AND', 'ANY', 'AS', 'ASC', 'AUTO_INCREMENT', 'BEGIN', 'BETWEEN', 'BY',
  'CASE', 'CAST', 'CHECK', 'COLUMN', 'COMMIT', 'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT_DATE',
  'CURRENT_TIMESTAMP', 'DATABASE', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'ELSE', 'END',
  'EXISTS', 'EXPLAIN', 'FALSE', 'FOREIGN', 'FROM', 'FULL', 'GROUP', 'HAVING', 'IF', 'ILIKE', 'IN',
  'INDEX', 'INNER', 'INSERT', 'INTERVAL', 'INTO', 'IS', 'JOIN', 'KEY', 'LEFT', 'LIKE', 'LIMIT',
  'NOT', 'NULL', 'OFFSET', 'ON', 'OR', 'ORDER', 'OUTER', 'PRIMARY', 'REFERENCES', 'RETURNING',
  'RIGHT', 'ROLLBACK', 'SCHEMA', 'SELECT', 'SET', 'SHOW', 'TABLE', 'THEN', 'TO', 'TRANSACTION',
  'TRUE', 'TRUNCATE', 'UNION', 'UNIQUE', 'UPDATE', 'USE', 'USING', 'VALUES', 'VIEW', 'WHEN',
  'WHERE', 'WITH', 'PRAGMA', 'DESCRIBE', 'USE', 'COMMENT', 'SERIAL', 'BIGSERIAL', 'JSONB',
  'FETCH', 'FIRST', 'NEXT', 'ROWS', 'ONLY', 'OFFSET', 'TOP', 'GO', 'EXEC', 'EXECUTE', 'MERGE',
  'DECLARE', 'EXCEPTION', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'PACKAGE', 'CURSOR', 'LOOP',
  'WHILE', 'RETURN', 'NEXTVAL', 'CURRVAL', 'CONNECT', 'PRIOR', 'START', 'WITHIN', 'OVER',
  'PARTITION', 'IDENTITY', 'SEQUENCE', 'TABLESPACE', 'MATERIALIZED', 'VARCHAR2', 'NVARCHAR2',
  'NUMBER', 'SYSDATE', 'DUAL', 'NVL', 'DECODE', 'GLOBAL', 'TEMPORARY',
  'AUTO_RANDOM', 'SHARD_ROW_ID_BITS', 'VARCHAR', 'NVARCHAR', 'TINYTEXT', 'MEDIUMTEXT',
  'LONGTEXT', 'BIT', 'VARBINARY', 'DATETIME2', 'UNIQUEIDENTIFIER', 'NEXTVAL', 'ROWNUM',
])

const REDIS_COMMANDS = new Set([
  'GET', 'SET', 'MGET', 'MSET', 'DEL', 'EXISTS', 'EXPIRE', 'TTL', 'INCR', 'DECR', 'APPEND',
  'HGET', 'HSET', 'HGETALL', 'HDEL', 'HKEYS', 'HVALS', 'HLEN', 'LPUSH', 'RPUSH', 'LPOP',
  'RPOP', 'LRANGE', 'LLEN', 'SADD', 'SREM', 'SMEMBERS', 'SCARD', 'ZADD', 'ZREM', 'ZRANGE',
  'ZSCORE', 'PING', 'INFO', 'KEYS', 'SCAN', 'FLUSHDB', 'FLUSHALL', 'EVAL', 'AUTH', 'SELECT',
  'MULTI', 'EXEC', 'DISCARD', 'TYPE', 'DUMP', 'RESTORE', 'CLIENT', 'CONFIG',
])

const FUNCTIONS = new Set([
  'COUNT', 'SUM', 'AVG', 'MAX', 'MIN', 'COALESCE', 'NULLIF', 'CAST', 'CONVERT', 'DATE', 'NOW',
  'CURRENT_TIMESTAMP', 'EXTRACT', 'LOWER', 'UPPER', 'TRIM', 'LENGTH', 'SUBSTRING', 'SUBSTR',
  'CONCAT', 'REPLACE', 'ROUND', 'FLOOR', 'CEIL', 'ABS', 'JSON_EXTRACT', 'JSON_AGG', 'ARRAY_AGG',
  'STRING_AGG', 'GROUP_CONCAT', 'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'IFNULL', 'ISNULL',
  'NVL', 'NVL2', 'DECODE', 'TO_CHAR', 'TO_DATE', 'TO_NUMBER', 'SYSDATE', 'GETDATE',
  'LISTAGG', 'LEN', 'DATEPART', 'DATEADD', 'DATEDIFF', 'CHAR_LENGTH', 'LOCATE',
  'WM_CONCAT', 'TO_TIMESTAMP', 'ADD_MONTHS', 'MONTHS_BETWEEN', 'LAST_DAY', 'GREATEST', 'LEAST',
])

const TABLE_HINTS = new Set(['SELECT', 'FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE', 'KEY', 'INDEX', 'VIEW'])

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))

export function highlightSql(code: string, dialect = 'SQL'): string {
  const isRedis = /redis/i.test(dialect)
  const keywords = isRedis ? REDIS_COMMANDS : SQL_KEYWORDS
  // Oracle / SQL Server / DB2 / PostgreSQL use '#' as an operator or identifier prefix, not a comment.
  const hashComment = !isRedis && !/postgres|oracle|sql server|mssql|db2|kingbase|opengauss|gaussdb|dameng/i.test(dialect)
  let out = ''
  let lastWord = ''
  let i = 0
  let firstWord = true

  while (i < code.length) {
    const ch = code[i]
    const rest = code.slice(i)

    if (rest.startsWith('--') || (hashComment && ch === '#')) {
      const end = code.indexOf('\n', i)
      const j = end < 0 ? code.length : end
      out += `<span class="tok-com">${esc(code.slice(i, j))}</span>`
      i = j
      continue
    }
    if (rest.startsWith('/*')) {
      const end = code.indexOf('*/', i + 2)
      const j = end < 0 ? code.length : end + 2
      out += `<span class="tok-com">${esc(code.slice(i, j))}</span>`
      i = j
      continue
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      while (j < code.length) {
        if (code[j] === '\\') { j += 2; continue }
        if (code[j] === ch) {
          if (code[j + 1] === ch) { j += 2; continue }
          j++
          break
        }
        j++
      }
      out += `<span class="tok-str">${esc(code.slice(i, Math.min(j, code.length)))}</span>`
      i = Math.min(j, code.length)
      continue
    }
    if (ch === '`') {
      const end = code.indexOf('`', i + 1)
      const j = end < 0 ? code.length : end + 1
      out += `<span class="tok-tbl">${esc(code.slice(i, j))}</span>`
      i = j
      continue
    }
    if (ch === '[') {
      const end = code.indexOf(']', i + 1)
      const j = end < 0 ? code.length : end + 1
      out += `<span class="tok-tbl">${esc(code.slice(i, j))}</span>`
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i
      while (j < code.length && /[0-9.]/.test(code[j])) j++
      out += `<span class="tok-num">${esc(code.slice(i, j))}</span>`
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < code.length && /[A-Za-z0-9_$]/.test(code[j])) j++
      const word = code.slice(i, j)
      const up = word.toUpperCase()
      let cls = ''
      if (isRedis && firstWord) cls = 'tok-cmd'
      else if (keywords.has(up)) cls = 'tok-kw'
      else if (FUNCTIONS.has(up) && code[j] === '(') cls = 'tok-fn'
      else if (TABLE_HINTS.has(lastWord)) cls = 'tok-tbl'
      out += cls ? `<span class="${cls}">${esc(word)}</span>` : esc(word)
      lastWord = up
      firstWord = false
      i = j
      continue
    }
    if ('(),.;=<>+-*/%!'.includes(ch)) {
      out += `<span class="tok-op">${esc(ch)}</span>`
      if (!/\s/.test(ch)) lastWord = ''
      i++
      continue
    }
    if (!/\s/.test(ch)) lastWord = ''
    out += esc(ch)
    i++
  }
  return `${out}\n`
}
