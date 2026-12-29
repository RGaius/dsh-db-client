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
  return `[${name}]`
}

const FIELDS: ConfigFieldSchema[] = [
  NAME_FIELD,
  HOST_FIELD,
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 1433, required: true },
  { key: 'database', label: '数据库', type: 'text', section: '基础' },
  { key: 'username', label: '用户名', type: 'text', section: '认证', default: 'sa' },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: PASSWORD_NOTE },
  {
    key: 'encrypt', label: '启用加密 (Encrypt)', type: 'checkbox', section: '高级', advanced: true, default: true,
  },
  {
    key: 'trustServerCertificate', label: '信任服务器证书', type: 'checkbox', section: '高级', advanced: true,
    when: v => Boolean(v.encrypt),
  },
  { key: 'instanceName', label: '实例名 (可选)', type: 'text', section: '高级', advanced: true },
  ...SSH_FIELDS,
  { key: 'connectTimeout', label: '连接超时 (ms)', type: 'number', section: '高级', advanced: true, default: 15000 },
]

function columnTypeName(type: unknown): string {
  if (type && typeof type === 'object') {
    const t0 = type as { name?: string; declaration?: string }
    if (t0.name) return t0.name
    if (t0.declaration) return t0.declaration.replace(/\(.*\)$/, '')
  }
  if (typeof type === 'function') return (type as { name?: string }).name ?? ''
  return String(type ?? '')
}

interface SelectResult {
  columns: Array<[string, string]>
  rows: unknown[][]
}

class SqlServerSession implements DriverSession {
  inTransaction = false
  private brokenReasonText?: string
  private tx: any
  private currentRequest: any
  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    private readonly mssql: any,
    private readonly pool: any,
    private readonly endpoint: ResolvedEndpoint,
  ) {
    if (typeof pool.on === 'function') {
      pool.on('error', (err: Error) => {
        this.brokenReasonText = err.message
        this.inTransaction = false
      })
    }
  }

  isBroken(): boolean { return this.brokenReasonText !== undefined }
  brokenReason(): string | undefined { return this.brokenReasonText }

  private ensureHealthy(): void {
    if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
  }

  private request(): any {
    return this.tx ? new this.mssql.Request(this.tx) : this.pool.request()
  }

  private bind(req: any, index: number, value: unknown): string {
    const name = `p${index}`
    if (value === null || value === undefined) req.input(name, this.mssql.NVarChar, null)
    else if (Buffer.isBuffer(value)) req.input(name, this.mssql.VarBinary, value)
    else req.input(name, value)
    return `@${name}`
  }

  private columnsOf(columnMap: Record<string, any> | undefined): Array<[string, string]> {
    if (!columnMap) return []
    const list = Object.values(columnMap).filter(Boolean) as Array<{ name?: string; index?: number; type?: unknown }>
    list.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    return list.map(c => [String(c.name ?? ''), normalizeColumnType(columnTypeName(c.type), 'SQL Server')])
  }

  private async runSelect(sql: string, params: unknown[]): Promise<SelectResult> {
    const req = this.request()
    params.forEach((value, idx) => this.bind(req, idx + 1, value))
    const res = await req.query(sql)
    const recordset = res.recordsets?.[0] ?? res.recordset
    const columnMap = recordset?.columns ?? res.recordset?.columns ?? res.recordsets?.[0]?.columns
    const columns = this.columnsOf(columnMap)
    const rows = (Array.isArray(recordset) ? recordset : []).map((row: Record<string, unknown>) =>
      columns.map(([name]) => cellValue(row[name])))
    return { columns, rows }
  }

  private async queryRows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
    const req = this.request()
    params.forEach((value, idx) => this.bind(req, idx + 1, value))
    const res = await req.query(sql)
    return (res.recordset ?? []) as Array<Record<string, unknown>>
  }

  async defaultSchema(): Promise<string | undefined> {
    try {
      const rows = await this.queryRows('SELECT SCHEMA_NAME() AS s')
      const schema = textOf(rows[0], 's')
      return schema || undefined
    } catch {
      return undefined
    }
  }

  async canonicalTableRef(target: TableRef): Promise<TableRef> {
    try {
      const schema = target.schema || await this.defaultSchema() || 'dbo'
      const rows = await this.queryRows(
        `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = @p1 AND TABLE_NAME = @p2`,
        [schema, target.table],
      )
      const row = rows[0]
      if (row) return { schema: textOf(row, 's'), table: textOf(row, 't') }
      return { ...target, schema }
    } catch {
      return target
    }
  }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const req = this.request()
    this.currentRequest = req
    try {
      this.ensureHealthy()
      const res = await req.query(applyRowLimit(statement.text, options.maxRows, 'SQL Server'))
      const recordset = res.recordsets?.[0] ?? res.recordset
      const columnMap = recordset?.columns ?? res.recordset?.columns ?? res.recordsets?.[0]?.columns
      if (columnMap && Object.keys(columnMap).length) {
        const columns = this.columnsOf(columnMap)
        const rawRows = (Array.isArray(recordset) ? recordset : []) as Array<Record<string, unknown>>
        const rows = rawRows.map(row => columns.map(([name]) => cellValue(row[name])))
        return {
          columns,
          rows: rows.slice(0, options.maxRows),
          truncated: rows.length > options.maxRows,
          durationMs: nowMs() - t0,
        }
      }
      const affected = Array.isArray(res.rowsAffected)
        ? res.rowsAffected.reduce((sum: number, n: number) => sum + (Number(n) || 0), 0)
        : Number(res.rowsAffected ?? 0)
      return { affectedRows: affected, durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    } finally {
      if (this.currentRequest === req) this.currentRequest = undefined
    }
  }

  async execParams(sql: string, params: unknown[], _options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const req = this.request()
    this.currentRequest = req
    try {
      this.ensureHealthy()
      params.forEach((value, idx) => this.bind(req, idx + 1, value))
      const res = await req.query(sql)
      const affected = Array.isArray(res.rowsAffected)
        ? res.rowsAffected.reduce((sum: number, n: number) => sum + (Number(n) || 0), 0)
        : Number(res.rowsAffected ?? 0)
      return { affectedRows: affected, durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    } finally {
      if (this.currentRequest === req) this.currentRequest = undefined
    }
  }

  async getPrimaryKeyColumns(target: TableRef): Promise<string[]> {
    const schema = target.schema || await this.defaultSchema() || 'dbo'
    const rows = await this.queryRows(
      `SELECT kcu.COLUMN_NAME AS name
       FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
       JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
         ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
        AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
        AND tc.TABLE_NAME = kcu.TABLE_NAME
       WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
         AND tc.TABLE_SCHEMA = @p1 AND tc.TABLE_NAME = @p2
       ORDER BY kcu.ORDINAL_POSITION`,
      [schema, target.table],
    )
    return rows.map(r => textOf(r, 'name'))
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (scope.length === 0) {
      const rows = await this.queryRows(
        `SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA
         WHERE SCHEMA_NAME NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')
           AND SCHEMA_NAME NOT LIKE 'db[_]%'
         ORDER BY SCHEMA_NAME`,
      )
      return rows.map(r => ({ name: textOf(r, 'name'), kind: 'schema' as const }))
    }
    if (scope.length === 1) {
      const rows = await this.queryRows(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = @p1 ORDER BY TABLE_NAME`,
        [scope[0]],
      )
      return rows.map(r => ({
        name: textOf(r, 'name'),
        kind: textOf(r, 'type').toUpperCase() === 'VIEW' ? 'view' as const : 'table' as const,
      }))
    }
    const rows = await this.queryRows(
      `SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = @p1 AND TABLE_NAME = @p2 ORDER BY ORDINAL_POSITION`,
      [scope[0], scope[1]],
    )
    return rows.map(r => ({ name: textOf(r, 'name'), kind: 'column' as const, type: textOf(r, 'type') }))
  }

  async readTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const canonical = await this.canonicalTableRef({
      schema: target.schema || await this.defaultSchema() || 'dbo',
      table: target.table,
    })
    const schema = canonical.schema || 'dbo'
    const table = canonical.table
    const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`
    const limit = Math.max(1, Math.min(opts.limit, 500))
    const pkCols = await this.getPrimaryKeyColumns({ schema, table })
    const params: unknown[] = []
    const bind = (value: unknown): string => {
      params.push(value)
      return `@p${params.length}`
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
      const colRows = await this.queryRows(
        `SELECT COLUMN_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = @p1 AND TABLE_NAME = @p2 ORDER BY ORDINAL_POSITION`,
        [schema, table],
      )
      const cols = colRows.map(r => quoteIdent(textOf(r, 'name')))
      if (cols.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + cols.map(c => `CAST(${c} AS NVARCHAR(MAX)) LIKE ${bind(like)}`).join(' OR ') + ')')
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
      const countSql = `SELECT COUNT(*) AS c FROM ${qualified}${baseWhere.length ? ' WHERE ' + baseWhere.join(' AND ') : ''}`
      const req = this.request()
      baseParams.forEach((value, idx) => this.bind(req, idx + 1, value))
      const res = await req.query(countSql)
      totalRows = Number(pick(res.recordset?.[0], 'c') ?? 0)
    }
    const order = orderSql || 'ORDER BY (SELECT NULL)'
    const pageSql = opts.offset !== undefined
      ? `${order} OFFSET ${Math.max(0, Number(opts.offset) || 0)} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`
      : `${order} OFFSET 0 ROWS FETCH NEXT ${limit + 1} ROWS ONLY`
    const sql = `SELECT * FROM ${qualified}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ${pageSql}`
    const sel = await this.runSelect(sql, params)
    const data = sel.rows
    const hasMore = data.length > limit
    const page = hasMore ? data.slice(0, limit) : data
    const last = page[page.length - 1]
    const nextCursor = cursorMode && last ? pkCols.map(pk => last[sel.columns.findIndex(([n]) => n === pk)]) : undefined
    return {
      columns: sel.columns, rows: page, hasMore, nextCursor, totalRows,
      editable: pkCols.length ? { schema, table, primaryKeys: pkCols } : undefined,
      truncated: opts.limit > 500, durationMs: nowMs() - t0,
    }
  }

  private sqlServerType(column: Record<string, unknown>): string {
    const type = textOf(column, 'DATA_TYPE').toLowerCase()
    const maxLen = pick(column, 'CHARACTER_MAXIMUM_LENGTH')
    const precision = pick(column, 'NUMERIC_PRECISION')
    const scale = pick(column, 'NUMERIC_SCALE')
    if (['char', 'varchar', 'nchar', 'nvarchar', 'binary', 'varbinary'].includes(type)) {
      if (maxLen === null || maxLen === undefined) return type
      const len = Number(maxLen)
      return `${type}(${len < 0 ? 'max' : len})`
    }
    if ((type === 'decimal' || type === 'numeric') && precision !== null && precision !== undefined) {
      return `${type}(${Number(precision)},${Number(scale ?? 0)})`
    }
    return type
  }

  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    const t0 = nowMs()
    const canonical = await this.canonicalTableRef({
      schema: target.schema || await this.defaultSchema() || 'dbo',
      table: target.table,
    })
    const schema = canonical.schema || 'dbo'
    const table = canonical.table
    try {
      const info = await this.queryRows(
        `SELECT TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @p1 AND TABLE_NAME = @p2`,
        [schema, table],
      )
      const typeRow = info[0]
      if (!typeRow) {
        return {
          ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'SQL Server',
          durationMs: nowMs() - t0,
          error: { message: t('err.tableOrViewNotFound', { schema, table }) },
        }
      }
      const kind = textOf(typeRow, 'type').toUpperCase() === 'VIEW' ? 'view' : 'table'
      const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`
      let body: string
      if (kind === 'view') {
        const defRows = await this.queryRows(`SELECT OBJECT_DEFINITION(OBJECT_ID(@p1)) AS def`, [qualified])
        const def = textOf(defRows[0], 'def')
        if (!def) return {
          ddl: '', kind, dialect: 'SQL Server', durationMs: nowMs() - t0,
          error: { message: t('err.noCreateStatement', { schema, table }) },
        }
        body = def.trim().replace(/;\s*$/, '')
      } else {
        const cols = await this.queryRows(
          `SELECT c.COLUMN_NAME, c.DATA_TYPE, c.CHARACTER_MAXIMUM_LENGTH,
                  c.NUMERIC_PRECISION, c.NUMERIC_SCALE, c.IS_NULLABLE, c.COLUMN_DEFAULT,
                  COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsIdentity') AS is_identity
           FROM INFORMATION_SCHEMA.COLUMNS c
           WHERE c.TABLE_SCHEMA = @p1 AND c.TABLE_NAME = @p2
           ORDER BY c.ORDINAL_POSITION`,
          [schema, table],
        )
        const pk = await this.queryRows(
          `SELECT kcu.COLUMN_NAME AS name, tc.CONSTRAINT_NAME AS constraint_name
           FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
           JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
             ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
            AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
            AND tc.TABLE_NAME = kcu.TABLE_NAME
           WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
             AND tc.TABLE_SCHEMA = @p1 AND tc.TABLE_NAME = @p2
           ORDER BY kcu.ORDINAL_POSITION`,
          [schema, table],
        )
        const lines = cols.map(c => {
          const name = textOf(c, 'COLUMN_NAME')
          const parts = [`  ${quoteIdent(name)} ${this.sqlServerType(c)}`]
          if (Number(pick(c, 'is_identity')) === 1) parts.push('IDENTITY(1,1)')
          if (textOf(c, 'IS_NULLABLE').toUpperCase() === 'NO') parts.push('NOT NULL')
          const def = pick(c, 'COLUMN_DEFAULT')
          if (def !== null && def !== undefined && String(def).trim()) parts.push(`DEFAULT ${String(def).trim()}`)
          return parts.join(' ')
        })
        if (pk.length) {
          const constraintName = textOf(pk[0], 'constraint_name')
          const pkCols = pk.map(r => quoteIdent(textOf(r, 'name'))).join(', ')
          lines.push(`  CONSTRAINT ${quoteIdent(constraintName)} PRIMARY KEY (${pkCols})`)
        }
        body = `CREATE TABLE ${qualified} (\n${lines.join(',\n')}\n)`
      }
      const header = t('ddl.header', {
        dialect: 'SQL Server', schema, table, viewSuffix: kind === 'view' ? t('ddl.viewSuffix') : '',
      })
      return { ddl: `${header}\n${body};\n`, kind, dialect: 'SQL Server', durationMs: nowMs() - t0 }
    } catch (err) {
      return {
        ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'SQL Server',
        durationMs: nowMs() - t0, error: { message: errorOf(err).message },
      }
    }
  }

  async begin(): Promise<void> {
    this.tx = new this.mssql.Transaction(this.pool)
    await this.tx.begin()
    this.inTransaction = true
  }
  async commit(): Promise<void> {
    if (!this.tx) { this.inTransaction = false; return }
    try { await this.tx.commit() } finally { this.tx = undefined; this.inTransaction = false }
  }
  async rollback(): Promise<void> {
    if (!this.tx) { this.inTransaction = false; return }
    try { await this.tx.rollback() } finally { this.tx = undefined; this.inTransaction = false }
  }
  async kill(): Promise<void> {
    try { this.currentRequest?.cancel?.() } catch { /* best-effort cancel */ }
  }
  async close(): Promise<void> {
    if (this.tx) await this.tx.rollback().catch(() => {})
    this.tx = undefined
    await this.pool.close().catch(() => {})
    await this.endpoint.close().catch(() => {})
  }
}

export class SqlServerDriver implements DataSourceDriver {
  readonly type = 'sqlserver'
  readonly label = 'SQL Server'
  readonly category = '关系型'
  readonly badge = 'MSSQL'
  readonly badgeClass = 'sqlserver'
  readonly description = 'SQL Server 2012+，支持加密连接、GO 批处理与 TOP/FETCH 分页'
  readonly dialect = 'SQL Server'
  readonly defaultPort = 1433
  readonly capabilities = { sql: true, transaction: true, schemaLevel: true, cancel: true, tableData: true, ddl: true }
  readonly fields = FIELDS

  private async connect(config: DataSourceConfig, secret: string | undefined, endpoint: ResolvedEndpoint): Promise<{ mssql: any; pool: any }> {
    const mssql = await loadOptionalPackage('mssql')
    const opts = config.options ?? {}
    const encrypt = opts.encrypt !== false
    const poolConfig = {
      server: endpoint.host,
      port: endpoint.port,
      user: config.username || undefined,
      password: secret,
      database: config.database || undefined,
      connectionTimeout: Number(opts.connectTimeout ?? 15000),
      requestTimeout: 30000,
      options: {
        encrypt,
        trustServerCertificate: opts.trustServerCertificate === true,
        enableArithAbort: true,
        instanceName: opts.instanceName ? String(opts.instanceName) : undefined,
      },
      pool: { max: 1, min: 0, idleTimeoutMillis: 30000 },
    }
    const pool = new mssql.ConnectionPool(poolConfig)
    await pool.connect()
    return { mssql, pool }
  }

  async testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult> {
    const t0 = nowMs()
    let endpoint: ResolvedEndpoint | undefined
    let pool: any
    try {
      endpoint = await resolveEndpoint(config, context, Number(config.options?.connectTimeout ?? 15000))
      const loaded = await this.connect(config, secret, endpoint)
      pool = loaded.pool
      if (typeof pool.on === 'function') pool.on('error', () => {})
      const res = await pool.request().query('SELECT @@VERSION AS version')
      const raw = String(res.recordset?.[0]?.version ?? '')
      const version = raw.split(/\r?\n/)[0]?.trim() || undefined
      return { ok: true, version, latencyMs: nowMs() - t0 }
    } catch (err) {
      return { ok: false, latencyMs: nowMs() - t0, error: (err as Error).message }
    } finally {
      await pool?.close().catch(() => {})
      await endpoint?.close().catch(() => {})
    }
  }

  async openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession> {
    const endpoint = await resolveEndpoint(config, context, Number(config.options?.connectTimeout ?? 15000))
    try {
      const { mssql, pool } = await this.connect(config, secret, endpoint)
      return new SqlServerSession(`s-${Date.now().toString(36)}`, config.id, this.type, true, mssql, pool, endpoint)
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
