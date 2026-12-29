import { SQL_IDENT } from './ident.ts'
import mysql from 'mysql2/promise'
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
import { buildTlsOptions, resolveEndpoint, type ResolvedEndpoint } from './net-options.ts'
import { HOST_FIELD, NAME_FIELD, PASSWORD_NOTE, SSH_FIELDS, SSL_FIELDS } from './fields.ts'
import {
  cellValue, errorOf, expandCursorPredicate, nowMs, ORACLE_SYSTEM_SCHEMAS, pick, textOf,
} from './util.ts'

type ObMode = 'mysql' | 'oracle'

const IDENT = SQL_IDENT
function quoteBacktick(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalIdentifier', { name }))
  return `\`${name}\``
}
function quoteOracle(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalIdentifier', { name }))
  return `"${name}"`
}

function modeOf(config: DataSourceConfig): ObMode {
  return config.options?.oceanbaseMode === 'oracle' ? 'oracle' : 'mysql'
}

const FIELDS: ConfigFieldSchema[] = [
  NAME_FIELD,
  HOST_FIELD,
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 2881, required: true },
  { key: 'database', label: '数据库', type: 'text', section: '基础' },
  {
    key: 'oceanbaseMode', label: '兼容模式', type: 'select', section: '基础', default: 'mysql',
    options: ['mysql', 'oracle'],
  },
  { key: 'username', label: '用户名', type: 'text', section: '认证', default: 'root@sys', note: '租户用户格式：user@tenant#cluster' },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: PASSWORD_NOTE },
  ...SSL_FIELDS,
  ...SSH_FIELDS,
  { key: 'connectTimeout', label: '连接超时 (ms)', type: 'number', section: '高级', advanced: true, default: 10000 },
]

class OceanBaseSession implements DriverSession {
  inTransaction = false
  private brokenReasonText?: string
  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    readonly mode: ObMode,
    private readonly conn: mysql.Connection,
    private readonly endpoint: ResolvedEndpoint,
    private readonly openAdminConn: () => Promise<mysql.Connection>,
  ) {
    this.conn.on('error', err => {
      this.brokenReasonText = (err as Error).message
      this.inTransaction = false
    })
  }

  isBroken(): boolean { return this.brokenReasonText !== undefined }
  brokenReason(): string | undefined { return this.brokenReasonText }

  private ensureHealthy(): void {
    if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
  }

  async defaultSchema(): Promise<string | undefined> {
    if (this.mode !== 'oracle') return undefined
    const [rows] = await this.conn.query('SELECT USER AS s FROM DUAL')
    return textOf((rows as Array<Record<string, unknown>>)[0], 's').toUpperCase() || undefined
  }

  async canonicalTableRef(target: TableRef): Promise<TableRef> {
    if (this.mode !== 'oracle') return target
    const schema = target.schema?.toUpperCase()
    if (!schema) return target
    const [rows] = await this.conn.query(
      `SELECT owner AS s, table_name AS t FROM all_tables WHERE owner = UPPER(?) AND table_name = UPPER(?)
       UNION ALL
       SELECT owner AS s, view_name AS t FROM all_views WHERE owner = UPPER(?) AND view_name = UPPER(?)`,
      [schema, target.table, schema, target.table],
    )
    const row = (rows as Array<Record<string, unknown>>)[0]
    if (row) return { schema: textOf(row, 's').toUpperCase(), table: textOf(row, 't').toUpperCase() }
    return { ...target, schema, table: target.table.toUpperCase() }
  }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    try {
      this.ensureHealthy()
      const dialect = this.mode === 'oracle' ? 'Oracle' : 'OceanBase'
      const [rows, fields] = await this.conn.query({
        sql: applyRowLimit(statement.text, options.maxRows, dialect),
        timeout: options.timeoutMs,
      })
      if (Array.isArray(rows) && fields && fields.length) {
        const columns: Array<[string, string]> = fields.map(f => [f.name, normalizeColumnType(f.type, 'MySQL')])
        const data = (rows as Array<Record<string, unknown>>).map(r => columns.map(([name]) => cellValue(r[name])))
        return { columns, rows: data.slice(0, options.maxRows), truncated: data.length > options.maxRows, durationMs: nowMs() - t0 }
      }
      const ok = rows as mysql.ResultSetHeader
      if (this.mode === 'oracle' && options.autoCommit && !this.inTransaction) {
        await this.conn.query('COMMIT')
      }
      return { affectedRows: ok.affectedRows ?? 0, durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    }
  }

  async execParams(sql: string, params: unknown[], options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    try {
      this.ensureHealthy()
      // Engine renders Oracle-dialect placeholders (:p1, :p2) for the resolved dialect,
      // but the MySQL protocol expects positional `?` binds.
      const text = this.mode === 'oracle' ? sql.replace(/:p\d+/g, '?') : sql
      const [rows] = await this.conn.query({ sql: text, timeout: options.timeoutMs }, params)
      if (this.mode === 'oracle' && options.autoCommit && !this.inTransaction) {
        await this.conn.query('COMMIT')
      }
      return { affectedRows: (rows as mysql.ResultSetHeader).affectedRows ?? 0, durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    }
  }

  async getPrimaryKeyColumns(target: TableRef): Promise<string[]> {
    if (this.mode === 'oracle') {
      const schema = (target.schema || await this.defaultSchema() || '').toUpperCase()
      if (!schema) return []
      const [rows] = await this.conn.query(
        `SELECT cols.column_name AS name
         FROM all_constraints cons
         JOIN all_cons_columns cols ON cols.owner = cons.owner
           AND cols.constraint_name = cons.constraint_name AND cols.table_name = cons.table_name
         WHERE cons.constraint_type = 'P' AND cons.owner = ? AND cons.table_name = UPPER(?)
         ORDER BY cols.position`,
        [schema, target.table],
      )
      return (rows as Array<Record<string, unknown>>).map(r => textOf(r, 'name'))
    }
    if (!target.schema) return []
    const [rows] = await this.conn.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_key = 'PRI' ORDER BY ordinal_position`,
      [target.schema, target.table],
    )
    return (rows as Array<{ column_name: string }>).map(r => r.column_name)
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (this.mode === 'oracle') {
      if (scope.length === 0) {
        const [rows] = await this.conn.query('SELECT username AS name FROM all_users ORDER BY username')
        return (rows as Array<Record<string, unknown>>)
          .map(r => textOf(r, 'name'))
          .filter(name => name && !name.startsWith('__') && !ORACLE_SYSTEM_SCHEMAS.includes(name.toUpperCase()))
          .map(name => ({ name, kind: 'schema' as const }))
      }
      if (scope.length === 1) {
        const [rows] = await this.conn.query(
          `SELECT table_name AS name, 'table' AS kind FROM all_tables
             WHERE owner = UPPER(?) AND table_name NOT LIKE 'BIN$%'
           UNION ALL
           SELECT view_name AS name, 'view' AS kind FROM all_views WHERE owner = UPPER(?)
           ORDER BY 1`,
          [scope[0], scope[0]],
        )
        return (rows as Array<Record<string, unknown>>).map(r => ({
          name: textOf(r, 'name'),
          kind: textOf(r, 'kind').toLowerCase() === 'view' ? 'view' as const : 'table' as const,
        }))
      }
      const [rows] = await this.conn.query(
        `SELECT column_name AS name, data_type AS type FROM all_tab_columns
         WHERE owner = UPPER(?) AND table_name = UPPER(?) ORDER BY column_id`,
        [scope[0], scope[1]],
      )
      return (rows as Array<Record<string, unknown>>).map(r => ({
        name: textOf(r, 'name'), kind: 'column' as const, type: textOf(r, 'type'),
      }))
    }

    if (scope.length === 0) {
      const [rows] = await this.conn.query('SHOW DATABASES')
      return (rows as Array<Record<string, string>>).map(r => ({ name: Object.values(r)[0], kind: 'database' }))
    }
    if (scope.length === 1) {
      const [rows] = await this.conn.query(
        'SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name',
        [scope[0]],
      )
      return (rows as Array<{ table_name: string; table_type: string }>).map(r => ({
        name: r.table_name,
        kind: r.table_type === 'VIEW' ? 'view' : 'table',
      }))
    }
    const [rows] = await this.conn.query(
      'SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
      [scope[0], scope[1]],
    )
    return (rows as Array<{ column_name: string; data_type: string }>).map(r => ({
      name: r.column_name, kind: 'column', type: r.data_type,
    }))
  }

  async readTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    if (this.mode === 'oracle') return this.readOracleTableData(target, opts)
    return this.readMysqlTableData(target, opts)
  }

  private async readMysqlTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const db = target.schema
    if (!db) throw new Error(t('err.mysqlNeedDb'))
    const qualified = `${quoteBacktick(db)}.${quoteBacktick(target.table)}`
    const limit = Math.max(1, Math.min(opts.limit, 500))
    const pkCols = await this.getPrimaryKeyColumns(target)
    const params: unknown[] = []
    const where: string[] = []
    for (const f of opts.filters ?? []) {
      const col = quoteBacktick(f.column)
      if (f.op === 'like') { where.push(`${col} LIKE ?`); params.push(`%${f.value}%`) }
      else if (f.op === 'gt') { where.push(`${col} > ?`); params.push(f.value) }
      else if (f.op === 'lt') { where.push(`${col} < ?`); params.push(f.value) }
      else { where.push(`${col} = ?`); params.push(f.value) }
    }
    if (opts.search?.trim()) {
      const [colRows] = await this.conn.query(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
        [db, target.table],
      )
      const cols = (colRows as Array<{ column_name: string }>).map(r => quoteBacktick(r.column_name))
      if (cols.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + cols.map(c => `CAST(${c} AS CHAR) LIKE ?`).join(' OR ') + ')')
        params.push(...cols.map(() => like))
      }
    }
    const hasCustomOrder = Boolean(opts.orderBy?.length)
    const orderSql = hasCustomOrder
      ? 'ORDER BY ' + opts.orderBy!.map(o => `${quoteBacktick(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
      : pkCols.length ? 'ORDER BY ' + pkCols.map(quoteBacktick).join(', ') + ' ASC' : ''
    const baseWhere = [...where]
    const baseParams = [...params]
    const cursorMode = pkCols.length > 0 && !hasCustomOrder && opts.offset === undefined
    if (cursorMode && opts.cursor !== undefined && opts.cursor !== null) {
      const vals = Array.isArray(opts.cursor) ? opts.cursor : [opts.cursor]
      if (vals.length === pkCols.length && vals.length > 0) {
        where.push(expandCursorPredicate(pkCols, quoteBacktick, v => { params.push(v); return '?' }, vals))
      }
    }
    let totalRows: number | undefined
    if (opts.count) {
      const [cr] = await this.conn.query(
        { sql: `SELECT COUNT(*) AS c FROM ${qualified}${baseWhere.length ? ' WHERE ' + baseWhere.join(' AND ') : ''}`, timeout: 30000 },
        baseParams,
      )
      totalRows = Number((cr as Array<{ c: unknown }>)[0]?.c ?? 0)
    }
    const pageParams = [...params, limit + 1]
    if (opts.offset !== undefined) pageParams.push(opts.offset)
    const sql = `SELECT * FROM ${qualified}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ${orderSql} LIMIT ?${opts.offset !== undefined ? ' OFFSET ?' : ''}`
    const [rows, fields] = await this.conn.query({ sql, timeout: 30000 }, pageParams)
    const columns: Array<[string, string]> = (fields ?? []).map(f => [f.name, normalizeColumnType(f.type, 'MySQL')])
    const data = (rows as Array<Record<string, unknown>>).map(r => columns.map(([name]) => cellValue(r[name])))
    const hasMore = data.length > limit
    const page = hasMore ? data.slice(0, limit) : data
    const last = page[page.length - 1]
    const nextCursor = cursorMode && last ? pkCols.map(pk => last[columns.findIndex(([n]) => n === pk)]) : undefined
    return {
      columns, rows: page, hasMore, nextCursor, totalRows,
      editable: pkCols.length ? { schema: db, table: target.table, primaryKeys: pkCols } : undefined,
      truncated: opts.limit > 500, durationMs: nowMs() - t0,
    }
  }

  private async readOracleTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const canonical = await this.canonicalTableRef({
      schema: target.schema || await this.defaultSchema(),
      table: target.table,
    })
    if (!canonical.schema) throw new Error(t('err.schemaRequired'))
    const schema = canonical.schema
    const qualified = `${quoteOracle(schema)}.${quoteOracle(canonical.table)}`
    const limit = Math.max(1, Math.min(opts.limit, 500))
    const pkCols = await this.getPrimaryKeyColumns({ schema, table: canonical.table })
    const params: unknown[] = []
    const where: string[] = []
    for (const f of opts.filters ?? []) {
      const col = quoteOracle(f.column)
      if (f.op === 'like') { where.push(`${col} LIKE ?`); params.push(`%${f.value}%`) }
      else if (f.op === 'gt') { where.push(`${col} > ?`); params.push(f.value) }
      else if (f.op === 'lt') { where.push(`${col} < ?`); params.push(f.value) }
      else { where.push(`${col} = ?`); params.push(f.value) }
    }
    if (opts.search?.trim()) {
      const [colRows] = await this.conn.query(
        `SELECT column_name AS name FROM all_tab_columns WHERE owner = UPPER(?) AND table_name = UPPER(?) ORDER BY column_id`,
        [schema, canonical.table],
      )
      const cols = (colRows as Array<Record<string, unknown>>).map(r => quoteOracle(textOf(r, 'name')))
      if (cols.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + cols.map(c => `CAST(${c} AS VARCHAR2(4000)) LIKE ?`).join(' OR ') + ')')
        params.push(...cols.map(() => like))
      }
    }
    const hasCustomOrder = Boolean(opts.orderBy?.length)
    const orderSql = hasCustomOrder
      ? 'ORDER BY ' + opts.orderBy!.map(o => `${quoteOracle(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
      : pkCols.length ? 'ORDER BY ' + pkCols.map(quoteOracle).join(', ') + ' ASC' : ''
    const baseWhere = [...where]
    const baseParams = [...params]
    const cursorMode = pkCols.length > 0 && !hasCustomOrder && opts.offset === undefined
    if (cursorMode && opts.cursor !== undefined && opts.cursor !== null) {
      const vals = Array.isArray(opts.cursor) ? opts.cursor : [opts.cursor]
      if (vals.length === pkCols.length && vals.length > 0) {
        where.push(expandCursorPredicate(pkCols, quoteOracle, v => { params.push(v); return '?' }, vals))
      }
    }
    let totalRows: number | undefined
    if (opts.count) {
      const [cr] = await this.conn.query(
        { sql: `SELECT COUNT(*) AS c FROM ${qualified}${baseWhere.length ? ' WHERE ' + baseWhere.join(' AND ') : ''}`, timeout: 30000 },
        baseParams,
      )
      totalRows = Number(pick((cr as Array<Record<string, unknown>>)[0], 'c') ?? 0)
    }
    const rowLimit = opts.offset !== undefined
      ? `OFFSET ${Math.max(0, Number(opts.offset) || 0)} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`
      : `FETCH FIRST ${limit + 1} ROWS ONLY`
    const sql = `SELECT * FROM ${qualified}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ${orderSql} ${rowLimit}`
    const [rows, fields] = await this.conn.query({ sql, timeout: 30000 }, params)
    const columns: Array<[string, string]> = (fields ?? []).map(f => [f.name, normalizeColumnType(f.type, 'MySQL')])
    const data = (rows as Array<Record<string, unknown>>).map(r => columns.map(([name]) => cellValue(r[name])))
    const hasMore = data.length > limit
    const page = hasMore ? data.slice(0, limit) : data
    const last = page[page.length - 1]
    const nextCursor = cursorMode && last ? pkCols.map(pk => last[columns.findIndex(([n]) => n === pk)]) : undefined
    return {
      columns, rows: page, hasMore, nextCursor, totalRows,
      editable: pkCols.length ? { schema, table: canonical.table, primaryKeys: pkCols } : undefined,
      truncated: opts.limit > 500, durationMs: nowMs() - t0,
    }
  }

  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    const t0 = nowMs()
    if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
    if (this.mode === 'oracle') {
      const canonical = await this.canonicalTableRef({ schema: target.schema || await this.defaultSchema(), table: target.table })
      const schema = canonical.schema || ''
      const table = canonical.table
      const [kindRows] = await this.conn.query(
        `SELECT 'TABLE' AS kind FROM all_tables WHERE owner = UPPER(?) AND table_name = UPPER(?)
         UNION ALL
         SELECT 'VIEW' AS kind FROM all_views WHERE owner = UPPER(?) AND view_name = UPPER(?)`,
        [schema, table, schema, table],
      )
      const kindRow = (kindRows as Array<Record<string, unknown>>)[0]
      if (!kindRow) {
        return {
          ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'Oracle', durationMs: nowMs() - t0,
          error: { message: t('err.tableOrViewNotFound', { schema, table }) },
        }
      }
      const kind = textOf(kindRow, 'kind').toLowerCase() === 'view' ? 'view' : 'table'
      try {
        const [rows] = await this.conn.query(
          `SELECT DBMS_METADATA.GET_DDL(?, ?, ?) AS ddl FROM DUAL`,
          [kind === 'view' ? 'VIEW' : 'TABLE', table, schema],
        )
        const ddlBody = String(pick((rows as Array<Record<string, unknown>>)[0], 'ddl') ?? '')
        if (!ddlBody) throw new Error(t('err.noCreateStatement', { schema, table }))
        const header = t('ddl.header', {
          dialect: 'Oracle', schema, table, viewSuffix: kind === 'view' ? t('ddl.viewSuffix') : '',
        })
        return { ddl: `${header}\n${ddlBody.trim().replace(/;\s*$/, '')};\n`, kind, dialect: 'Oracle', durationMs: nowMs() - t0 }
      } catch (err) {
        return { ddl: '', kind, dialect: 'Oracle', durationMs: nowMs() - t0, error: { message: errorOf(err).message } }
      }
    }

    if (!target.schema) {
      return { ddl: '', kind: 'table', dialect: 'OceanBase', durationMs: nowMs() - t0, error: { message: t('err.mysqlDdlNeedDb') } }
    }
    const typeRows = await this.conn.query(
      'SELECT table_type FROM information_schema.tables WHERE table_schema = ? AND table_name = ?',
      [target.schema, target.table],
    ) as unknown as [Array<{ table_type: string }>, unknown]
    const tableType = typeRows[0][0]?.table_type
    if (!tableType) {
      return {
        ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'OceanBase', durationMs: nowMs() - t0,
        error: { message: t('err.tableOrViewNotFound', { schema: target.schema, table: target.table }) },
      }
    }
    const kind: 'table' | 'view' = tableType === 'VIEW' ? 'view' : 'table'
    const qualified = `${quoteBacktick(target.schema)}.${quoteBacktick(target.table)}`
    const [rows] = await this.conn.query(`SHOW CREATE ${kind === 'view' ? 'VIEW' : 'TABLE'} ${qualified}`) as unknown as [
      Array<Record<string, unknown>>, unknown,
    ]
    const row = rows[0] ?? {}
    const wanted = kind === 'view' ? 'Create View' : 'Create Table'
    const ddlBody = Object.entries(row).find(([k]) => k.toLowerCase() === wanted.toLowerCase())?.[1]
      ?? Object.values(row).find(v => typeof v === 'string' && /^CREATE /i.test(v))
    if (typeof ddlBody !== 'string') {
      return {
        ddl: '', kind, dialect: 'OceanBase', durationMs: nowMs() - t0,
        error: { message: t('err.noCreateStatement', { schema: target.schema, table: target.table }) },
      }
    }
    const header = t('ddl.header', {
      dialect: 'OceanBase', schema: target.schema, table: target.table, viewSuffix: kind === 'view' ? t('ddl.viewSuffix') : '',
    })
    return { ddl: `${header}\n${ddlBody.trim().replace(/;\s*$/, '')};\n`, kind, dialect: 'OceanBase', durationMs: nowMs() - t0 }
  }

  async begin(): Promise<void> {
    if (this.mode === 'mysql') await this.conn.query('BEGIN')
    this.inTransaction = true
  }
  async commit(): Promise<void> { await this.conn.query('COMMIT'); this.inTransaction = false }
  async rollback(): Promise<void> { await this.conn.query('ROLLBACK'); this.inTransaction = false }
  async kill(): Promise<void> {
    const threadId = this.conn.threadId
    if (!threadId) return
    const admin = await this.openAdminConn()
    try { await admin.query(`KILL QUERY ${Number(threadId)}`) }
    finally { await admin.end().catch(() => {}) }
  }
  async close(): Promise<void> {
    await this.conn.end().catch(() => {})
    await this.endpoint.close().catch(() => {})
  }
}

export class OceanBaseDriver implements DataSourceDriver {
  readonly type = 'oceanbase'
  readonly label = 'OceanBase'
  readonly category = '关系型'
  readonly badge = 'OB'
  readonly badgeClass = 'oceanbase'
  readonly description = 'OceanBase 4.x（MySQL / Oracle 兼容模式），MySQL 协议接入，支持表数据、DDL 与事务'
  readonly dialect = 'OceanBase'
  readonly defaultPort = 2881
  readonly capabilities = { sql: true, transaction: true, schemaLevel: false, cancel: true, tableData: true, ddl: true }
  readonly fields = FIELDS

  resolveDialect(config: DataSourceConfig): string {
    return modeOf(config) === 'oracle' ? 'Oracle' : 'OceanBase'
  }

  private connectionOptions(config: DataSourceConfig, secret?: string, endpoint?: ResolvedEndpoint) {
    const opts = config.options ?? {}
    const mode = modeOf(config)
    return {
      host: endpoint?.host ?? config.host,
      port: endpoint?.port ?? config.port,
      user: config.username || (mode === 'oracle' ? 'SYS' : 'root@sys'),
      password: secret,
      database: mode === 'oracle' ? undefined : config.database,
      ssl: buildTlsOptions(opts, Boolean(opts.ssl)),
      connectTimeout: Number(opts.connectTimeout ?? 10000),
      multipleStatements: false,
    }
  }

  async testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult> {
    const t0 = nowMs()
    let conn: mysql.Connection | undefined
    let endpoint: ResolvedEndpoint | undefined
    try {
      endpoint = await resolveEndpoint(config, context, Number(config.options?.connectTimeout ?? 10000))
      conn = await mysql.createConnection(this.connectionOptions(config, secret, endpoint))
      let version: string | undefined
      if (modeOf(config) === 'oracle') {
        try {
          const [rows] = await conn.query('SELECT BANNER AS v FROM V$VERSION')
          version = textOf((rows as Array<Record<string, unknown>>)[0], 'v')
        } catch {
          const [rows] = await conn.query('SELECT VERSION() AS v')
          version = textOf((rows as Array<Record<string, unknown>>)[0], 'v')
        }
      } else {
        const [rows] = await conn.query('SELECT VERSION() AS version')
        version = textOf((rows as Array<Record<string, unknown>>)[0], 'version')
      }
      return { ok: true, version, latencyMs: nowMs() - t0 }
    } catch (err) {
      return { ok: false, latencyMs: nowMs() - t0, error: (err as Error).message }
    } finally {
      await conn?.end().catch(() => {})
      await endpoint?.close().catch(() => {})
    }
  }

  async openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession> {
    const timeout = Number(config.options?.connectTimeout ?? 10000)
    const endpoint = await resolveEndpoint(config, context, timeout)
    const mode = modeOf(config)
    try {
      const conn = await mysql.createConnection(this.connectionOptions(config, secret, endpoint))
      return new OceanBaseSession(
        `s-${Date.now().toString(36)}`, config.id, this.type, true, mode, conn, endpoint,
        () => mysql.createConnection({
          ...this.connectionOptions(config, secret, endpoint), database: undefined,
        }),
      )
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
