import type { MetadataNode } from '../shared/types.ts'

export type CompletionKind = 'keyword' | 'function' | 'table' | 'column' | 'database' | 'command' | 'key'

export interface CompletionItem {
  label: string
  kind: CompletionKind
  detail?: string
  insertText?: string
  /** internal ranking score, not rendered */
  score: number
}

export interface MetadataCatalog {
  databases: string[]
  tables: Array<{ schema: string; name: string; type?: string; columns: Array<{ name: string; type?: string }> }>
  keys: string[]
}

const SQL_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS', 'USING',
  'GROUP', 'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL',
  'AND', 'OR', 'NOT', 'IN', 'EXISTS', 'BETWEEN', 'LIKE', 'ILIKE', 'IS', 'NULL',
  'TRUE', 'FALSE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CREATE', 'DROP', 'ALTER',
  'TABLE', 'VIEW', 'INDEX', 'DATABASE', 'SCHEMA', 'PRIMARY', 'FOREIGN', 'KEY',
  'REFERENCES', 'DEFAULT', 'UNIQUE', 'CHECK', 'CONSTRAINT', 'ADD', 'COLUMN',
  'RENAME', 'TO', 'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION', 'WITH', 'RECURSIVE',
  'RETURNING', 'EXPLAIN', 'ANALYZE', 'TRUNCATE', 'GRANT', 'REVOKE', 'DESC', 'ASC',
  'ON CONFLICT', 'DO NOTHING', 'DO UPDATE',
]

const DIALECT_KEYWORDS: Record<string, string[]> = {
  POSTGRESQL: ['JSONB', 'UUID', 'TIMESTAMPTZ', 'SERIAL', 'BIGSERIAL', 'SIMILAR TO', 'MATERIALIZED VIEW'],
  MYSQL: ['AUTO_INCREMENT', 'UNSIGNED', 'ENGINE', 'CHARSET', 'TINYINT', 'DATETIME', 'ENUM', 'STRAIGHT_JOIN'],
  OCEANBASE: ['AUTO_INCREMENT', 'UNSIGNED', 'CHARSET', 'DATETIME', 'SHOW TABLES', 'EXPLAIN'],
  ORACLE: ['VARCHAR2', 'NVARCHAR2', 'NUMBER', 'CLOB', 'BLOB', 'SYSDATE', 'FROM DUAL', 'FETCH FIRST', 'CONNECT BY', 'START WITH', 'NVL', 'DECODE', 'MERGE INTO'],
  'SQL SERVER': ['TOP', 'IDENTITY', 'NVARCHAR', 'DATETIME2', 'UNIQUEIDENTIFIER', 'BIT', 'GETDATE', 'ISNULL', 'GO', 'EXEC', 'OFFSET', 'FETCH NEXT', 'MERGE INTO'],
  MSSQL: ['TOP', 'IDENTITY', 'NVARCHAR', 'DATETIME2', 'UNIQUEIDENTIFIER', 'BIT', 'GETDATE', 'ISNULL', 'GO', 'EXEC'],
  DB2: ['FETCH FIRST', 'WITH UR', 'WITH CS', 'GENERATED ALWAYS', 'IDENTITY', 'VARCHAR', 'TIMESTAMP', 'CURRENT SCHEMA', 'CURRENT DATE', 'SYSCAT'],
  PLSQL: ['VARCHAR2', 'NUMBER', 'CLOB', 'SYSDATE', 'FROM DUAL', 'BEGIN', 'DECLARE', 'EXCEPTION', 'NVL', 'DECODE'],
  DAMENG: ['VARCHAR2', 'NUMBER', 'CLOB', 'BLOB', 'SYSDATE', 'FROM DUAL', 'FETCH FIRST', 'CONNECT BY', 'START WITH', 'NVL', 'DECODE', 'MERGE INTO', 'ROWNUM'],
  KINGBASE: ['JSONB', 'UUID', 'TIMESTAMPTZ', 'SERIAL', 'BIGSERIAL', 'SIMILAR TO', 'MATERIALIZED VIEW', 'SYSDATE', 'NVL', 'DECODE'],
  OPENGAUSS: ['JSONB', 'UUID', 'TIMESTAMPTZ', 'SERIAL', 'BIGSERIAL', 'SIMILAR TO', 'MATERIALIZED VIEW', 'DISTRIBUTE BY', 'TO CHAR'],
  TIDB: ['AUTO_INCREMENT', 'UNSIGNED', 'ENGINE', 'CHARSET', 'TINYINT', 'DATETIME', 'ENUM', 'AUTO_RANDOM', 'SHARD_ROW_ID_BITS', 'CLUSTERED'],
  POLARDB: ['AUTO_INCREMENT', 'UNSIGNED', 'ENGINE', 'CHARSET', 'TINYINT', 'DATETIME', 'ENUM', 'GLOBAL INDEX'],
  TDSQL: ['AUTO_INCREMENT', 'UNSIGNED', 'ENGINE', 'CHARSET', 'TINYINT', 'DATETIME', 'ENUM', 'SHARDKEY'],
}

const SQL_FUNCTIONS = [
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'NULLIF', 'NOW',
  'CURRENT_TIMESTAMP', 'DATE_TRUNC', 'LOWER', 'UPPER', 'TRIM', 'LENGTH',
  'SUBSTRING', 'CONCAT', 'CAST', 'ROUND', 'ABS', 'FLOOR', 'CEIL', 'JSON_EXTRACT',
  'NVL', 'DECODE', 'TO_CHAR', 'TO_DATE', 'TO_NUMBER', 'SYSDATE', 'GETDATE', 'ISNULL', 'LISTAGG',
]

const REDIS_COMMANDS = [
  'GET', 'SET', 'DEL', 'EXISTS', 'EXPIRE', 'TTL', 'PING', 'KEYS', 'SCAN', 'MGET',
  'MSET', 'INCR', 'DECR', 'HGET', 'HSET', 'HGETALL', 'HDEL', 'LPUSH', 'RPUSH',
  'LPOP', 'RPOP', 'LRANGE', 'SADD', 'SMEMBERS', 'SREM', 'ZADD', 'ZRANGE', 'ZREM',
  'INFO', 'FLUSHDB', 'SELECT', 'DBSIZE', 'TYPE', 'RENAME', 'PERSIST', 'ECHO', 'QUIT',
]

export interface WordContext {
  start: number
  prefix: string
  qualifier: string
}

/** Resolve the identifier being typed at the caret, plus an optional `alias.` qualifier.
 *  `extended` allows `:` / `-` / `.` inside Redis key tokens. */
export function getWordBefore(text: string, caret: number, extended = false): WordContext {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)))
  const dotted = before.match(/([A-Za-z_][\w$]*)\.([A-Za-z_][\w$]*)$/)
  if (dotted) return { start: caret - dotted[2].length, prefix: dotted[2], qualifier: dotted[1] }
  const afterDot = before.match(/([A-Za-z_][\w$]*)\.$/)
  if (afterDot) return { start: caret, prefix: '', qualifier: afterDot[1] }
  const word = before.match(extended ? /[\w:.-]+$/ : /[A-Za-z_][\w$]*$/)
  return word ? { start: caret - word[0].length, prefix: word[0], qualifier: '' } : { start: caret, prefix: '', qualifier: '' }
}

/** Build a completion catalog purely from the metadata already held by the object tree cache. */
export function buildCatalogFromNodes(nodeCache: Map<string, MetadataNode[]>, connectionId: string): MetadataCatalog {
  const catalog: MetadataCatalog = { databases: [], tables: [], keys: [] }
  const roots = nodeCache.get(`ds:${connectionId}`) ?? []
  for (const root of roots) {
    if (root.kind === 'database' || root.kind === 'schema' || root.kind === 'db') {
      catalog.databases.push(root.name)
      const scope = `db:${connectionId}:${root.name}`
      for (const node of nodeCache.get(scope) ?? []) {
        if (node.kind === 'table' || node.kind === 'view') {
          const columns = (nodeCache.get(`${scope}:${node.name}`) ?? [])
            .filter(c => c.kind === 'column')
            .map(c => ({ name: c.name, type: c.type }))
          catalog.tables.push({ schema: root.name, name: node.name, type: node.type ?? node.kind, columns })
        } else if (node.kind === 'key') {
          catalog.keys.push(node.name)
        }
      }
    }
  }
  return catalog
}

/** Extract `FROM table AS alias` / `JOIN table alias` mappings from SQL before the caret. */
function extractAliases(text: string): Map<string, string> {
  const aliases = new Map<string, string>()
  const ident = '(?:[`"\\[])?[\\w$]+(?:[`"\\]])?'
  const re = new RegExp(`\\b(?:FROM|JOIN)\\s+(${ident}(?:\\.${ident})?)\\s+(?:AS\\s+)?([A-Za-z_][\\w$]*)`, 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    aliases.set(m[2].toLowerCase(), m[1].replace(/[`"[\]]/g, '').split('.').pop()!)
  }
  return aliases
}

export interface CompletionContext {
  text: string
  caret: number
  dialect: string
  sql: boolean
  catalog: MetadataCatalog
  activeDb?: string
  limit?: number
}

export function buildCompletions(ctx: CompletionContext): CompletionItem[] {
  const { text, caret, dialect, sql, catalog, activeDb = '', limit = 12 } = ctx
  const { start, prefix, qualifier } = getWordBefore(text, caret, !sql)
  const p = prefix.toLowerCase()
  const q = qualifier.toLowerCase()
  if (!p && !q) return []
  const out: CompletionItem[] = []
  const fromCtx = sql && !q && /\b(?:FROM|JOIN)\s+$/i.test(text.slice(0, start))

  const push = (label: string, kind: CompletionKind, base: number, detail?: string) => {
    if (!label || p && !label.toLowerCase().startsWith(p)) return
    const exact = label.toLowerCase() === p
    const match = p ? (exact ? 0 : 1) : 0
    out.push({ label, kind, detail, score: match * 10 + base })
  }

  if (!sql) {
    for (const cmd of REDIS_COMMANDS) push(cmd, 'command', 0, '命令')
    for (const key of catalog.keys) push(key, 'key', 1, '键')
    for (const db of catalog.databases) push(db, 'database', 2, '数据库')
  } else if (q) {
    const aliases = extractAliases(text)
    const targetName = aliases.get(q) ?? q
    const matched = catalog.tables.filter(t =>
      t.name.toLowerCase() === targetName || `${t.schema}.${t.name}`.toLowerCase() === targetName,
    )
    if (matched.length) {
      for (const table of matched) {
        for (const col of table.columns) push(col.name, 'column', 0, col.type ?? table.name)
      }
    } else {
      for (const table of catalog.tables.filter(t => t.schema.toLowerCase() === q)) {
        push(table.name, 'table', 1, '表')
      }
      for (const db of catalog.databases) push(db, 'database', 2, '数据库')
    }
  } else {
    const dialectKey = dialect.toUpperCase()
    const kwBase = fromCtx ? 30 : 2
    for (const kw of SQL_KEYWORDS) push(kw, 'keyword', kwBase, '关键字')
    for (const kw of DIALECT_KEYWORDS[dialectKey] ?? []) push(kw, 'keyword', kwBase, dialect)
    for (const fn of SQL_FUNCTIONS) push(fn, 'function', 3, '函数')
    const active = activeDb.toLowerCase()
    const orderedTables = [...catalog.tables].sort((a, b) =>
      Number(b.schema.toLowerCase() === active) - Number(a.schema.toLowerCase() === active),
    )
    for (const table of orderedTables) {
      push(table.name, 'table', table.schema.toLowerCase() === active ? 0 : 2, table.schema || table.type)
    }
    for (const db of catalog.databases) push(db, 'database', fromCtx ? 15 : 4, '库 / Schema')
    // Also surface columns of tables already referenced in the current SQL.
    const referenced = new Set(
      [...text.matchAll(/\b(?:FROM|JOIN)\s+([`"[]?[\w$]+[`"'\]]?)/gi)]
        .map(m => m[1].replace(/[`"[\]]/g, '').split('.').pop()!.toLowerCase()),
    )
    for (const table of catalog.tables) {
      if (!referenced.has(table.name.toLowerCase())) continue
      for (const col of table.columns) push(col.name, 'column', fromCtx ? 20 : 1, col.type ?? table.name)
    }
  }

  const seen = new Set<string>()
  return out
    .filter(it => { const k = `${it.kind}:${it.label.toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true })
    .sort((a, b) => a.score - b.score || a.label.localeCompare(b.label))
    .slice(0, limit)
}
