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
  cellValue, errorOf, expandCursorPredicate, nowMs, ORACLE_SYSTEM_SCHEMAS, pick, textOf,
} from './util.ts'

const IDENT = SQL_IDENT
function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalIdentifier', { name }))
  return `"${name}"`
}

/** Build the Oracle EZConnect / TNS connect string for service name or SID connections. */
export function buildOracleConnectString(
  host: string,
  port: number,
  target: string,
  connectType: string,
  useTcps = false,
): string {
  const database = target.trim()
  const protocol = useTcps ? 'TCPS' : 'TCP'
  if (connectType === 'sid') {
    return `(DESCRIPTION=(ADDRESS=(PROTOCOL=${protocol})(HOST=${host.trim()})(PORT=${Number(port)}))(CONNECT_DATA=(SID=${database})))`
  }
  return useTcps
    ? `tcps://${host.trim()}:${Number(port)}/${database}`
    : `${host.trim()}:${Number(port)}/${database}`
}

const FIELDS: ConfigFieldSchema[] = [
  NAME_FIELD,
  HOST_FIELD,
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 1521, required: true },
  { key: 'database', label: '服务名 / SID', type: 'text', section: '基础', required: true },
  {
    key: 'connectType', label: '连接类型', type: 'select', section: '基础', default: 'serviceName',
    options: ['serviceName', 'sid'],
  },
  { key: 'username', label: '用户名', type: 'text', section: '认证', required: true },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: PASSWORD_NOTE },
  {
    key: 'role', label: '连接权限', type: 'select', section: '认证', default: 'normal',
    options: ['normal', 'sysdba', 'sysoper'],
  },
  { key: 'ssl', label: '启用 TCPS', type: 'checkbox', section: '高级', advanced: true },
  ...SSH_FIELDS,
]

let oracleConfigured = false
async function loadOracle(): Promise<any> {
  const oracledb = await loadOptionalPackage('oracledb')
  if (!oracleConfigured) {
    oracleConfigured = true
    try {
      oracledb.fetchAsString = [oracledb.CLOB, oracledb.NCLOB]
      oracledb.fetchAsBuffer = [oracledb.BLOB]
    } catch { /* older / future driver versions may expose different configuration points */ }
  }
  return oracledb
}

function normalizeOracleMetaType(oracledb: any, meta: { dbType?: unknown; name?: string }): string {
  const raw = meta.dbType as { value?: unknown } | number | undefined
  const numeric = typeof raw === 'object' && raw !== null && raw.value !== undefined
    ? Number(raw.value)
    : Number(raw)
  if (Number.isFinite(numeric)) return normalizeColumnType(numeric, 'Oracle')
  const name = (raw as { name?: string } | undefined)?.name
    ?? (meta.dbType as { name?: string } | undefined)?.name
    ?? meta.dbType
  if (typeof name === 'string' && name.startsWith('DB_TYPE_')) {
    return normalizeColumnType(name.slice('DB_TYPE_'.length), 'Oracle')
  }
  return normalizeColumnType(String(meta.dbType ?? ''), 'Oracle')
}

class OracleSession implements DriverSession {
  inTransaction = false
  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    private readonly oracledb: any,
    private readonly conn: any,
    private readonly endpoint: ResolvedEndpoint,
  ) {}

  isBroken(): boolean { return false }

  private async rowsOf(sql: string, binds: Record<string, unknown> = {}): Promise<Array<Record<string, unknown>>> {
    const res = await this.conn.execute(sql, binds, { outFormat: this.oracledb.OUT_FORMAT_OBJECT })
    return (res.rows ?? []) as Array<Record<string, unknown>>
  }

  async defaultSchema(): Promise<string | undefined> {
    try {
      const rows = await this.rowsOf(`SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS s FROM dual`)
      const schema = textOf(rows[0], 's')
      return schema ? schema.toUpperCase() : undefined
    } catch {
      return undefined
    }
  }

  async canonicalTableRef(target: TableRef): Promise<TableRef> {
    const schema = (target.schema || await this.defaultSchema() || '').toUpperCase()
    if (!schema) return { ...target, table: target.table.toUpperCase() }
    const rows = await this.rowsOf(
      `SELECT owner AS owner, table_name AS table_name FROM all_tables
         WHERE owner = UPPER(:owner) AND table_name = UPPER(:table)
       UNION ALL
       SELECT owner AS owner, view_name AS table_name FROM all_views
         WHERE owner = UPPER(:owner) AND view_name = UPPER(:table)`,
      { owner: schema, table: target.table },
    )
    const row = rows[0]
    if (row) return { schema: textOf(row, 'owner').toUpperCase(), table: textOf(row, 'table_name').toUpperCase() }
    return { schema, table: target.table.toUpperCase() }
  }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    try {
      const res = await this.conn.execute(
        applyRowLimit(statement.text, options.maxRows, 'Oracle'),
        [],
        {
          outFormat: this.oracledb.OUT_FORMAT_ARRAY,
          maxRows: options.maxRows + 1,
          autoCommit: Boolean(options.autoCommit) && !this.inTransaction,
        },
      )
      const meta = (res.metaData ?? []) as Array<{ name?: string; dbType?: unknown }>
      if (meta.length) {
        const columns: Array<[string, string]> = meta.map(m => [
          String(m.name ?? ''),
          normalizeOracleMetaType(this.oracledb, m),
        ])
        const rawRows = (res.rows ?? []) as unknown[][]
        const rows = rawRows.map(r => r.map(cellValue))
        return {
          columns,
          rows: rows.slice(0, options.maxRows),
          truncated: rows.length > options.maxRows,
          durationMs: nowMs() - t0,
        }
      }
      return { affectedRows: Number(res.rowsAffected ?? 0), durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    }
  }

  async execParams(sql: string, params: unknown[], options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    try {
      // buildRowMutation emits named binds (:p1, :p2, ...) for Oracle.
      const binds: Record<string, unknown> = {}
      params.forEach((value, idx) => { binds[`p${idx + 1}`] = value })
      const res = await this.conn.execute(sql, binds, {
        autoCommit: Boolean(options.autoCommit) && !this.inTransaction,
      } as Record<string, unknown>)
      return { affectedRows: Number(res.rowsAffected ?? 0), durationMs: nowMs() - t0 }
    } catch (err) {
      return { durationMs: nowMs() - t0, error: errorOf(err) }
    }
  }

  async getPrimaryKeyColumns(target: TableRef): Promise<string[]> {
    const schema = (target.schema || await this.defaultSchema() || '').toUpperCase()
    if (!schema) return []
    const rows = await this.rowsOf(
      `SELECT cols.column_name AS column_name
       FROM all_constraints cons
       JOIN all_cons_columns cols ON cols.owner = cons.owner
         AND cols.constraint_name = cons.constraint_name AND cols.table_name = cons.table_name
       WHERE cons.constraint_type = 'P' AND cons.owner = :owner AND cons.table_name = UPPER(:table)
       ORDER BY cols.position`,
      { owner: schema, table: target.table },
    )
    return rows.map(r => textOf(r, 'column_name'))
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (scope.length === 0) {
      const rows = await this.rowsOf('SELECT username AS name FROM all_users ORDER BY username')
      return rows
        .map(r => textOf(r, 'name'))
        .filter(name => name && !ORACLE_SYSTEM_SCHEMAS.includes(name.toUpperCase()))
        .map(name => ({ name, kind: 'schema' as const }))
    }
    if (scope.length === 1) {
      const rows = await this.rowsOf(
        `SELECT table_name AS name, 'table' AS kind FROM all_tables
           WHERE owner = UPPER(:owner) AND table_name NOT LIKE 'BIN$%'
         UNION ALL
         SELECT view_name AS name, 'view' AS kind FROM all_views WHERE owner = UPPER(:owner)
         ORDER BY 1`,
        { owner: scope[0] },
      )
      return rows.map(r => ({
        name: textOf(r, 'name'),
        kind: textOf(r, 'kind').toLowerCase() === 'view' ? 'view' as const : 'table' as const,
      }))
    }
    const rows = await this.rowsOf(
      `SELECT column_name AS name, data_type AS type FROM all_tab_columns
       WHERE owner = UPPER(:owner) AND table_name = UPPER(:table) ORDER BY column_id`,
      { owner: scope[0], table: scope[1] },
    )
    return rows.map(r => ({ name: textOf(r, 'name'), kind: 'column' as const, type: textOf(r, 'type') }))
  }

  async readTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const canonical = await this.canonicalTableRef({
      schema: target.schema || await this.defaultSchema(),
      table: target.table,
    })
    if (!canonical.schema) throw new Error(t('err.oracleNeedService'))
    const schema = canonical.schema
    const table = canonical.table
    const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`
    const limit = Math.max(1, Math.min(opts.limit, 500))
    const pkCols = await this.getPrimaryKeyColumns({ schema, table })
    const binds: Record<string, unknown> = {}
    const bind = (value: unknown): string => {
      const name = `p${Object.keys(binds).length + 1}`
      binds[name] = value
      return `:${name}`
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
      const colRows = await this.rowsOf(
        `SELECT column_name AS name FROM all_tab_columns WHERE owner = :owner AND table_name = :table ORDER BY column_id`,
        { owner: schema, table },
      )
      const cols = colRows.map(r => quoteIdent(textOf(r, 'name')))
      if (cols.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + cols.map(c => `CAST(${c} AS VARCHAR2(4000)) LIKE ${bind(like)}`).join(' OR ') + ')')
      }
    }
    const hasCustomOrder = Boolean(opts.orderBy?.length)
    const orderSql = hasCustomOrder
      ? 'ORDER BY ' + opts.orderBy!.map(o => `${quoteIdent(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
      : pkCols.length ? 'ORDER BY ' + pkCols.map(quoteIdent).join(', ') + ' ASC' : ''
    const baseWhere = [...where]
    const baseBinds = { ...binds }
    const cursorMode = pkCols.length > 0 && !hasCustomOrder && opts.offset === undefined
    if (cursorMode && opts.cursor !== undefined && opts.cursor !== null) {
      const vals = Array.isArray(opts.cursor) ? opts.cursor : [opts.cursor]
      if (vals.length === pkCols.length && vals.length > 0) {
        where.push(expandCursorPredicate(pkCols, quoteIdent, bind, vals))
      }
    }
    let totalRows: number | undefined
    if (opts.count) {
      const cr = await this.conn.execute(
        `SELECT COUNT(*) AS c FROM ${qualified}${baseWhere.length ? ' WHERE ' + baseWhere.join(' AND ') : ''}`,
        baseBinds,
        { outFormat: this.oracledb.OUT_FORMAT_ARRAY },
      )
      totalRows = Number((cr.rows?.[0] as unknown[] | undefined)?.[0] ?? 0)
    }
    const rowLimit = opts.offset !== undefined
      ? `OFFSET ${Math.max(0, Number(opts.offset) || 0)} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`
      : `FETCH FIRST ${limit + 1} ROWS ONLY`
    const sql = `SELECT * FROM ${qualified}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ${orderSql} ${rowLimit}`
    const res = await this.conn.execute(sql, binds, { outFormat: this.oracledb.OUT_FORMAT_ARRAY })
    const meta = (res.metaData ?? []) as Array<{ name?: string; dbType?: unknown }>
    const columns: Array<[string, string]> = meta.map(m => [
      String(m.name ?? ''),
      normalizeOracleMetaType(this.oracledb, m),
    ])
    const data = ((res.rows ?? []) as unknown[][]).map(r => r.map(cellValue))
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

  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    const t0 = nowMs()
    const canonical = await this.canonicalTableRef({
      schema: target.schema || await this.defaultSchema(),
      table: target.table,
    })
    const schema = canonical.schema || ''
    const table = canonical.table
    try {
      const kindRows = await this.rowsOf(
        `SELECT 'TABLE' AS kind FROM all_tables WHERE owner = :owner AND table_name = :table
         UNION ALL
         SELECT 'VIEW' AS kind FROM all_views WHERE owner = :owner AND view_name = :table`,
        { owner: schema, table },
      )
      const kindRow = kindRows[0]
      if (!kindRow) {
        return {
          ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'Oracle', durationMs: nowMs() - t0,
          error: { message: t('err.tableOrViewNotFound', { schema, table }) },
        }
      }
      const kind = textOf(kindRow, 'kind').toLowerCase() === 'view' ? 'view' : 'table'
      const rows = await this.rowsOf(
        `SELECT DBMS_METADATA.GET_DDL(:otype, :tname, :owner) AS ddl FROM dual`,
        { otype: kind === 'view' ? 'VIEW' : 'TABLE', tname: table, owner: schema },
      )
      const ddlBody = textOf(rows[0], 'ddl')
      if (!ddlBody) throw new Error(t('err.noCreateStatement', { schema, table }))
      const header = t('ddl.header', {
        dialect: 'Oracle', schema, table, viewSuffix: kind === 'view' ? t('ddl.viewSuffix') : '',
      })
      return { ddl: `${header}\n${ddlBody.trim().replace(/;\s*$/, '')};\n`, kind, dialect: 'Oracle', durationMs: nowMs() - t0 }
    } catch (err) {
      return {
        ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'Oracle',
        durationMs: nowMs() - t0, error: { message: errorOf(err).message },
      }
    }
  }

  async begin(): Promise<void> { this.inTransaction = true }
  async commit(): Promise<void> { await this.conn.commit(); this.inTransaction = false }
  async rollback(): Promise<void> { await this.conn.rollback(); this.inTransaction = false }
  async kill(): Promise<void> {
    try {
      if (typeof this.conn.break === 'function') this.conn.break(() => {})
    } catch { /* best-effort interrupt */ }
  }
  async close(): Promise<void> {
    await this.conn.close().catch(() => {})
    await this.endpoint.close().catch(() => {})
  }
}

export class OracleDriver implements DataSourceDriver {
  readonly type = 'oracle'
  readonly label = 'Oracle'
  readonly category = '关系型'
  readonly badge = 'ORA'
  readonly badgeClass = 'oracle'
  readonly description = 'Oracle 12c+，Thin 模式直连（无需 Instant Client），支持服务名 / SID 与 PL/SQL'
  readonly dialect = 'Oracle'
  readonly defaultPort = 1521
  readonly capabilities = { sql: true, transaction: true, schemaLevel: true, cancel: true, tableData: true, ddl: true }
  readonly fields = FIELDS

  private async connect(config: DataSourceConfig, secret: string | undefined, endpoint: ResolvedEndpoint | undefined): Promise<{ oracledb: any; conn: any }> {
    const oracledb = await loadOracle()
    const opts = config.options ?? {}
    const target = config.database?.trim() ?? ''
    if (!target) throw new Error(t('err.oracleNeedService'))
    const connectString = buildOracleConnectString(
      endpoint?.host ?? config.host,
      endpoint?.port ?? config.port,
      target,
      String(opts.connectType ?? 'serviceName'),
      Boolean(opts.ssl),
    )
    const params: Record<string, unknown> = {
      user: config.username ?? '',
      password: secret ?? '',
      connectString,
    }
    if (opts.role === 'sysdba') params.privilege = oracledb.SYSDBA
    else if (opts.role === 'sysoper') params.privilege = oracledb.SYSOPER
    const conn = await oracledb.getConnection(params)
    return { oracledb, conn }
  }

  async testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult> {
    const t0 = nowMs()
    let endpoint: ResolvedEndpoint | undefined
    let conn: any
    try {
      endpoint = await resolveEndpoint(config, context)
      const loaded = await this.connect(config, secret, endpoint)
      conn = loaded.conn
      await conn.execute('SELECT 1 AS ok FROM dual')
      const version = typeof conn.oracleServerVersionString === 'string'
        ? conn.oracleServerVersionString
        : undefined
      return { ok: true, version, latencyMs: nowMs() - t0 }
    } catch (err) {
      return { ok: false, latencyMs: nowMs() - t0, error: (err as Error).message }
    } finally {
      await conn?.close().catch(() => {})
      await endpoint?.close().catch(() => {})
    }
  }

  async openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession> {
    const endpoint = await resolveEndpoint(config, context)
    try {
      const { oracledb, conn } = await this.connect(config, secret, endpoint)
      return new OracleSession(`s-${Date.now().toString(36)}`, config.id, this.type, true, oracledb, conn, endpoint)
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
