import { SQL_IDENT } from './ident.ts'
import type {
  ConfigFieldSchema,
  ConnectionTestResult,
  DataSourceConfig,
  ExecutionResult,
  MetadataNode,
  RunOptions,
  Statement,
  TableDataOptions,
  TableDdlResult,
  TableRef,
} from '../../shared/types.ts'
import type { DataSourceDriver, DriverContext, DriverSession } from './types.ts'
import { t } from '../i18n.ts'
import { normalizeColumnType } from './coltype.ts'
import { applyRowLimit } from './limit.ts'
import { resolveEndpoint, type ResolvedEndpoint } from './net-options.ts'
import { HOST_FIELD, NAME_FIELD, PASSWORD_NOTE, SSH_FIELDS } from './fields.ts'
import { loadOptionalPackage } from './optional.ts'
import {
  cellValue, errorOf, expandCursorPredicate, nowMs, pick, textOf,
} from './util.ts'

const IDENT = SQL_IDENT
function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalIdentifier', { name }))
  return `"${name}"`
}

function connValue(value: string): string {
  return /[;{}]/.test(value) ? `{${value.replace(/\}/g, '}}')}}` : value
}

/** Build an IBM CLI / ibm_db connection string. */
export function buildDb2ConnString(
  config: DataSourceConfig,
  secret: string | undefined,
  endpoint?: { host: string; port: number },
): string {
  if (!config.database?.trim()) throw new Error(t('err.db2NeedDb'))
  const opts = config.options ?? {}
  const parts = [
    `DATABASE=${connValue(config.database.trim())}`,
    `HOSTNAME=${connValue(endpoint?.host ?? config.host)}`,
    `PORT=${Number(endpoint?.port ?? config.port)}`,
    'PROTOCOL=TCPIP',
    `UID=${connValue(config.username ?? '')}`,
    `PWD=${connValue(secret ?? '')}`,
  ]
  if (opts.ssl) parts.push('SECURITY=SSL')
  return `${parts.join(';')};`
}

const FIELDS: ConfigFieldSchema[] = [
  NAME_FIELD,
  HOST_FIELD,
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 50000, required: true },
  { key: 'database', label: '数据库', type: 'text', section: '基础', required: true },
  { key: 'username', label: '用户名', type: 'text', section: '认证' },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: PASSWORD_NOTE },
  { key: 'ssl', label: '启用 SSL', type: 'checkbox', section: '高级', advanced: true },
  ...SSH_FIELDS,
  { key: 'connectTimeout', label: '连接超时 (ms)', type: 'number', section: '高级', advanced: true, default: 10000 },
]

class Db2Session implements DriverSession {
  inTransaction = false
  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    private readonly db: any,
    private readonly endpoint: ResolvedEndpoint,
  ) {}

  private async query(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
    const rows = params.length
      ? await this.db.query(sql, params)
      : await this.db.query(sql)
    return (rows ?? []) as Array<Record<string, unknown>>
  }

  async defaultSchema(): Promise<string | undefined> {
    try {
      const rows = await this.query('SELECT CURRENT SCHEMA AS s FROM SYSIBM.SYSDUMMY1')
      const value = pick(rows[0], 's')
      return value === undefined || value === null ? undefined : String(value).trim()
    } catch {
      return undefined
    }
  }

  async canonicalTableRef(target: TableRef): Promise<TableRef> {
    const schema = (target.schema || await this.defaultSchema() || '').toUpperCase()
    if (!schema) return { ...target, table: target.table.toUpperCase() }
    try {
      const rows = await this.query(
        `SELECT TABSCHEMA AS s, TABNAME AS t FROM SYSCAT.TABLES
         WHERE TABSCHEMA = ? AND TABNAME = UPPER(?) FETCH FIRST 1 ROWS ONLY`,
        [schema, target.table],
      )
      const row = rows[0]
      if (row) return { schema: textOf(row, 's'), table: textOf(row, 't') }
    } catch { /* fall through to folded names */ }
    return { schema, table: target.table.toUpperCase() }
  }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    let result: any
    try {
      const sql = applyRowLimit(statement.text, options.maxRows, 'DB2')
      const out = await this.db.queryResult(sql)
      result = Array.isArray(out) ? out[0] : out
      if (!result) return { affectedRows: 0, durationMs: nowMs() - t0 }
      let meta: Array<Record<string, unknown>> = []
      try {
        meta = (result.getColumnMetadataSync?.() ?? []) as Array<Record<string, unknown>>
      } catch { meta = [] }
      if (meta.length) {
        const columns: Array<[string, string]> = meta.map((c, idx) => {
          const name = String(c.SQL_DESC_NAME ?? c.name ?? `col${idx + 1}`)
          const type = normalizeColumnType(String(c.SQL_DESC_TYPE_NAME ?? ''), 'DB2')
          return [name, type]
        })
        const raw = (await result.fetchAll()) as Array<Record<string, unknown> | unknown[]>
        const data = raw.map(row => {
          if (Array.isArray(row)) return row.map(cellValue)
          return columns.map(([name]) => cellValue(pick(row, name)))
        })
        return {
          columns,
          rows: data.slice(0, options.maxRows),
          truncated: data.length > options.maxRows,
          durationMs: nowMs() - t0,
        }
      }
      let affected = 0
      try { affected = Number(result.getAffectedRowsSync?.() ?? 0) } catch { affected = 0 }
      return { affectedRows: affected, durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    } finally {
      try { await result?.close?.() } catch { /* result already closed */ }
    }
  }

  async execParams(sql: string, params: unknown[], _options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    let stmt: any
    try {
      stmt = await this.db.prepare(sql)
      const affected = await stmt.executeNonQuery(params)
      return { affectedRows: Number(affected ?? 0), durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    } finally {
      try { await stmt?.close?.() } catch { /* statement already closed */ }
    }
  }

  async getPrimaryKeyColumns(target: TableRef): Promise<string[]> {
    const schema = (target.schema || await this.defaultSchema() || '').toUpperCase()
    if (!schema) return []
    try {
      const rows = await this.query(
        `SELECT k.COLNAME AS name FROM SYSCAT.INDEXES i
         JOIN SYSCAT.INDEXCOLUSE k ON i.INDSCHEMA = k.INDSCHEMA AND i.INDNAME = k.INDNAME
         WHERE i.TABSCHEMA = ? AND i.TABNAME = ? AND i.UNIQUERULE = 'P'
         ORDER BY k.COLSEQ`,
        [schema, target.table.toUpperCase()],
      )
      return rows.map(r => textOf(r, 'name'))
    } catch {
      return []
    }
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (scope.length === 0) {
      const rows = await this.query(
        `SELECT SCHEMANAME AS name FROM SYSCAT.SCHEMATA
         WHERE SCHEMANAME NOT LIKE 'SYS%' ORDER BY SCHEMANAME`,
      )
      return rows.map(r => ({ name: textOf(r, 'name'), kind: 'schema' as const }))
    }
    if (scope.length === 1) {
      const rows = await this.query(
        `SELECT TABNAME AS name, TYPE AS type FROM SYSCAT.TABLES
         WHERE TABSCHEMA = ? AND TYPE IN ('T', 'V', 'M') ORDER BY TABNAME`,
        [scope[0]],
      )
      return rows.map(r => ({
        name: textOf(r, 'name'),
        kind: textOf(r, 'type').toUpperCase() === 'T' ? 'table' as const : 'view' as const,
      }))
    }
    const rows = await this.query(
      `SELECT COLNAME AS name, TYPENAME AS type FROM SYSCAT.COLUMNS
       WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY COLNO`,
      [scope[0], scope[1]],
    )
    return rows.map(r => ({ name: textOf(r, 'name'), kind: 'column' as const, type: textOf(r, 'type') }))
  }

  private async tableColumns(schema: string, table: string): Promise<Array<[string, string]>> {
    try {
      const rows = await this.query(
        `SELECT COLNAME AS name, TYPENAME AS type FROM SYSCAT.COLUMNS
         WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY COLNO`,
        [schema, table],
      )
      return rows.map(r => [textOf(r, 'name'), normalizeColumnType(textOf(r, 'type'), 'DB2')])
    } catch {
      return []
    }
  }

  async readTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const canonical = await this.canonicalTableRef({
      schema: target.schema || await this.defaultSchema(),
      table: target.table,
    })
    if (!canonical.schema) throw new Error(t('err.schemaRequired'))
    const schema = canonical.schema
    const table = canonical.table
    const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`
    const limit = Math.max(1, Math.min(opts.limit, 500))
    const pkCols = await this.getPrimaryKeyColumns({ schema, table })
    const params: unknown[] = []
    const bind = (value: unknown): string => {
      params.push(value)
      return '?'
    }
    const where: string[] = []
    for (const f of opts.filters ?? []) {
      const col = quoteIdent(f.column)
      if (f.op === 'like') where.push(`${col} LIKE ${bind(`%${f.value}%`)}`)
      else if (f.op === 'gt') where.push(`${col} > ${bind(f.value)}`)
      else if (f.op === 'lt') where.push(`${col} < ${bind(f.value)}`)
      else where.push(`${col} = ${bind(f.value)}`)
    }
    if (opts.search?.trim()) {
      const colMeta = await this.tableColumns(schema, table)
      if (colMeta.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + colMeta.map(([name]) => `CAST(${quoteIdent(name)} AS VARCHAR(4000)) LIKE ${bind(like)}`).join(' OR ') + ')')
      }
    }
    const hasCustomOrder = Boolean(opts.orderBy?.length)
    const orderSql = hasCustomOrder
      ? 'ORDER BY ' + opts.orderBy!.map(o => `${quoteIdent(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
      : pkCols.length ? 'ORDER BY ' + pkCols.map(quoteIdent).join(', ') + ' ASC' : ''
    const baseWhere = [...where]
    const baseParams = [...params]
    const cursorMode = pkCols.length > 0 && !hasCustomOrder && opts.offset === undefined
    if (cursorMode && opts.cursor !== undefined && opts.cursor !== null) {
      const vals = Array.isArray(opts.cursor) ? opts.cursor : [opts.cursor]
      if (vals.length === pkCols.length && vals.length > 0) {
        where.push(expandCursorPredicate(pkCols, quoteIdent, bind, vals))
      }
    }
    let totalRows: number | undefined
    if (opts.count) {
      const rows = await this.query(
        `SELECT COUNT(*) AS c FROM ${qualified}${baseWhere.length ? ' WHERE ' + baseWhere.join(' AND ') : ''}`,
        baseParams,
      )
      totalRows = Number(pick(rows[0], 'c') ?? 0)
    }
    const pageTail = opts.offset !== undefined
      ? `OFFSET ${Math.max(0, Number(opts.offset) || 0)} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`
      : `FETCH FIRST ${limit + 1} ROWS ONLY`
    const sql = `SELECT * FROM ${qualified}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ${orderSql} ${pageTail}`
    const raw = await this.query(sql, params)
    let columns = await this.tableColumns(schema, table)
    if (!columns.length && raw.length) {
      columns = Object.keys(raw[0]).map(name => [name, ''])
    }
    const data = raw.map(row => columns.map(([name]) => cellValue(pick(row, name))))
    const hasMore = data.length > limit
    const page = hasMore ? data.slice(0, limit) : data
    const last = page[page.length - 1]
    const nextCursor = cursorMode && last ? pkCols.map(pk => last[columns.findIndex(([n]) => n === pk)]) : undefined
    return {
      columns, rows: page, hasMore, nextCursor, totalRows,
      editable: pkCols.length ? { schema, table, primaryKeys: pkCols } : undefined,
      truncated: opts.limit > 500, durationMs: nowMs() - t0,
    }
  }

  private db2Type(row: Record<string, unknown>): string {
    const type = textOf(row, 'TYPENAME').toLowerCase()
    const length = Number(pick(row, 'LENGTH') ?? 0)
    const scale = Number(pick(row, 'SCALE') ?? 0)
    if (type === 'decimal' || type === 'decfloat' || type === 'numeric') {
      return scale > 0 ? `${type}(${length},${scale})` : `${type}(${length})`
    }
    if (['character', 'varchar', 'graphic', 'vargraphic', 'binary', 'varbinary'].includes(type) && length > 0) {
      return `${type}(${length})`
    }
    return type
  }

  private async buildBasicDdl(schema: string, table: string, kind: 'table' | 'view'): Promise<string> {
    if (kind === 'view') {
      const rows = await this.query(
        `SELECT TEXT AS definition FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ? AND VIEWNAME = ?`,
        [schema, table],
      )
      const def = textOf(rows[0], 'definition')
      if (!def) throw new Error(t('err.noCreateStatement', { schema, table }))
      return `CREATE VIEW ${quoteIdent(schema)}.${quoteIdent(table)} AS ${def.trim().replace(/;\s*$/, '')}`
    }
    const cols = await this.query(
      `SELECT COLNAME, TYPENAME, LENGTH, SCALE, NULLS, DEFAULT, IDENTITY
       FROM SYSCAT.COLUMNS WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY COLNO`,
      [schema, table],
    )
    const pk = await this.getPrimaryKeyColumns({ schema, table })
    const lines = cols.map(c => {
      const parts = [`  ${quoteIdent(textOf(c, 'COLNAME'))} ${this.db2Type(c)}`]
      if (textOf(c, 'IDENTITY').toUpperCase() === 'Y') parts.push('GENERATED ALWAYS AS IDENTITY')
      if (textOf(c, 'NULLS').toUpperCase() === 'N') parts.push('NOT NULL')
      const def = pick(c, 'DEFAULT')
      if (def !== null && def !== undefined && String(def).trim()) parts.push(`DEFAULT ${String(def).trim()}`)
      return parts.join(' ')
    })
    if (pk.length) lines.push(`  PRIMARY KEY (${pk.map(quoteIdent).join(', ')})`)
    return `CREATE TABLE ${quoteIdent(schema)}.${quoteIdent(table)} (\n${lines.join(',\n')}\n)`
  }

  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    const t0 = nowMs()
    const canonical = await this.canonicalTableRef({
      schema: target.schema || await this.defaultSchema(),
      table: target.table,
    })
    const schema = canonical.schema || ''
    const table = canonical.table
    let kind: 'table' | 'view' = target.kind === 'view' ? 'view' : 'table'
    try {
      const rows = await this.query(
        `SELECT TYPE AS type FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TABNAME = ?`,
        [schema, table],
      )
      const typeRow = rows[0]
      if (!typeRow) {
        return {
          ddl: '', kind, dialect: 'DB2', durationMs: nowMs() - t0,
          error: { message: t('err.tableOrViewNotFound', { schema, table }) },
        }
      }
      kind = textOf(typeRow, 'type').toUpperCase() === 'T' ? 'table' : 'view'
      let body = ''
      try {
        const metaRows = await this.query(
          `SELECT SYSPROC.DBMS_METADATA.GET_DDL(?, ?, ?) AS ddl FROM SYSIBM.SYSDUMMY1`,
          [kind === 'view' ? 'VIEW' : 'TABLE', table, schema],
        )
        body = textOf(metaRows[0], 'ddl')
      } catch { body = '' }
      if (!body.trim()) body = await this.buildBasicDdl(schema, table, kind)
      const header = t('ddl.header', {
        dialect: 'DB2', schema, table, viewSuffix: kind === 'view' ? t('ddl.viewSuffix') : '',
      })
      return { ddl: `${header}\n${body.trim().replace(/;\s*$/, '')};\n`, kind, dialect: 'DB2', durationMs: nowMs() - t0 }
    } catch (err) {
      return {
        ddl: '', kind, dialect: 'DB2', durationMs: nowMs() - t0,
        error: { message: errorOf(err).message },
      }
    }
  }

  async begin(): Promise<void> { await this.db.beginTransaction(); this.inTransaction = true }
  async commit(): Promise<void> { await this.db.commitTransaction(); this.inTransaction = false }
  async rollback(): Promise<void> { await this.db.rollbackTransaction(); this.inTransaction = false }
  async close(): Promise<void> {
    if (this.inTransaction) await this.db.rollbackTransaction().catch(() => {})
    await this.db.close().catch(() => {})
    await this.endpoint.close().catch(() => {})
  }
}

export class Db2Driver implements DataSourceDriver {
  readonly type = 'db2'
  readonly label = 'IBM Db2'
  readonly category = '关系型'
  readonly badge = 'DB2'
  readonly badgeClass = 'db2'
  readonly description = 'IBM Db2 for LUW 11.x+，基于 ibm_db 原生驱动，支持 FETCH FIRST 分页与 SYSCAT 元数据'
  readonly dialect = 'DB2'
  readonly defaultPort = 50000
  readonly capabilities = { sql: true, transaction: true, schemaLevel: true, cancel: false, tableData: true, ddl: true }
  readonly fields = FIELDS

  async testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult> {
    const t0 = nowMs()
    let endpoint: ResolvedEndpoint | undefined
    let db: any
    try {
      const ibmdb = await loadOptionalPackage('ibm_db')
      endpoint = await resolveEndpoint(config, context, Number(config.options?.connectTimeout ?? 10000))
      db = await ibmdb.open(buildDb2ConnString(config, secret, endpoint))
      let version: string | undefined
      try {
        const rows = await db.query('SELECT SERVICE_LEVEL FROM TABLE(SYSPROC.ENV_GET_INST_INFO())')
        version = textOf(rows?.[0], 'SERVICE_LEVEL') || undefined
      } catch {
        try {
          const rows = await db.query('VALUES CURRENT SERVER')
          const first = rows?.[0]
          version = first ? String(Object.values(first)[0] ?? '') || undefined : undefined
        } catch { /* version is optional */ }
      }
      return { ok: true, version, latencyMs: nowMs() - t0 }
    } catch (err) {
      return { ok: false, latencyMs: nowMs() - t0, error: (err as Error).message }
    } finally {
      if (db) {
        try { await db.close() } catch { /* connection already closed */ }
      }
      await endpoint?.close().catch(() => {})
    }
  }

  async openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession> {
    const endpoint = await resolveEndpoint(config, context, Number(config.options?.connectTimeout ?? 10000))
    try {
      const ibmdb = await loadOptionalPackage('ibm_db')
      const db = await ibmdb.open(buildDb2ConnString(config, secret, endpoint))
      return new Db2Session(`s-${Date.now().toString(36)}`, config.id, this.type, true, db, endpoint)
    } catch (err) {
      await endpoint.close().catch(() => {})
      throw err
    }
  }

  async getMetadata(session: DriverSession, scope?: string[]): Promise<MetadataNode[]> {
    return session.getMetadata(scope)
  }

  async readTableData(session: DriverSession, target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    if (!session.readTableData) throw new Error(t('err.sessionNoTableData'))
    return session.readTableData(target, opts)
  }

  async getTableDdl(session: DriverSession, target: TableRef): Promise<TableDdlResult> {
    if (!session.getTableDdl) throw new Error(t('err.sessionNoDdl'))
    return session.getTableDdl(target)
  }

  async getPrimaryKeyColumns(session: DriverSession, target: TableRef): Promise<string[]> {
    if (!session.getPrimaryKeyColumns) return []
    return session.getPrimaryKeyColumns(target)
  }
}
