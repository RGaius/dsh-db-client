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
import { cellValue, errorOf, expandCursorPredicate, nowMs, pick, textOf } from './util.ts'

const IDENT = SQL_IDENT
function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalIdentifier', { name }))
  return `"${name}"`
}

/** DM8 default connection string: host:port (SYSDBA / SYSAUDITOR / custom users supported). */
export function buildDamengConnectString(host: string, port: number): string {
  return `${host.trim()}:${Number(port)}`
}

/** DM maintained schemas hidden from the object tree; SYSDBA stays visible because it is the default admin schema. */
export const DAMENG_SYSTEM_SCHEMAS = [
  'SYS', 'SYSTEM', 'SYSAUDITOR', 'SYSSSO', 'CTISYS', 'SYSJOB', 'SYSGEO', 'SYSGEO2', 'SYSYW',
]

const FIELDS: ConfigFieldSchema[] = [
  NAME_FIELD,
  HOST_FIELD,
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 5236, required: true },
  { key: 'database', label: '默认模式 (可选)', type: 'text', section: '基础' },
  { key: 'username', label: '用户名', type: 'text', section: '认证', default: 'SYSDBA', required: true },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: PASSWORD_NOTE },
  ...SSH_FIELDS,
  { key: 'connectTimeout', label: '连接超时 (ms)', type: 'number', section: '高级', advanced: true, default: 10000 },
]

let damengConfigured = false
async function loadDameng(): Promise<any> {
  const dmdb = await loadOptionalPackage('dmdb')
  if (!damengConfigured) {
    damengConfigured = true
    try {
      // Match node-oracledb behavior: CLOB as String, BLOB as Buffer; keep DATE/NUMBER intact.
      dmdb.fetchAsString = [dmdb.CLOB]
      dmdb.fetchAsBuffer = [dmdb.BLOB]
      // 默认 extendedMetaData=false 只返回列名，开启后才能拿到 dbType/dbTypeName 等列类型信息
      dmdb.extendedMetaData = true
    } catch { /* future driver versions may expose different configuration points */ }
  }
  return dmdb
}

/** dmdb 连接断开后的错误判定：网络/连接类错误将使会话标记为 broken 以便自动重建 */
function isConnectionLossError(err: unknown): boolean {
  const e = err as { code?: string | number; message?: string; errorNum?: number }
  const code = String(e?.code ?? '').toUpperCase()
  if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'ERR_SOCKET_CLOSED'].includes(code)) return true
  const msg = String(e?.message ?? err ?? '')
  return /(?:connection|connect|session|socket|通信|连接)\s*(?:is\s+)?(?:closed|reset|terminated|broken|refused|aborted|reset by peer|断开|关闭|失效)|socket hang up|ECONNRESET|EPIPE|not connected|已断开/i.test(msg)
}

const IDLE_PING_MS = 30000

export function metaColumns(res: { metaData?: unknown }): Array<[string, string]> {
  const raw = res.metaData as unknown
  if (!Array.isArray(raw) || raw.length === 0) return []
  const list = (Array.isArray(raw[0]) ? raw[0] : raw) as Array<Record<string, unknown>>
  return list.map(meta => {
    const name = String(meta.name ?? '')
    const typeName = meta.dbTypeName
    const rawType = typeof typeName === 'string' && typeName.trim() ? typeName : meta.dbType as string | number | undefined
    return [name, normalizeColumnType(rawType, 'Dameng')]
  })
}

export class DamengSession implements DriverSession {
  inTransaction = false
  private brokenReasonText?: string
  private lastUsedAt = Date.now()

  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    private readonly dmdb: any,
    private readonly conn: any,
    private readonly endpoint: ResolvedEndpoint,
  ) {}

  isBroken(): boolean { return this.brokenReasonText !== undefined }
  brokenReason(): string | undefined { return this.brokenReasonText }

  private markBroken(err: unknown): void {
    if (!isConnectionLossError(err)) return
    this.brokenReasonText = errorOf(err).message
    this.inTransaction = false
  }

  /** 空闲一段时间后复用时先 ping 探活，避免 TCP 半开连接被持续复用 */
  async verifyAlive(): Promise<boolean> {
    if (this.brokenReasonText) return false
    if (Date.now() - this.lastUsedAt < IDLE_PING_MS) return true
    try {
      await this.conn.ping()
      this.lastUsedAt = Date.now()
      return true
    } catch (err) {
      this.markBroken(err)
      if (!this.brokenReasonText) this.brokenReasonText = errorOf(err).message
      return false
    }
  }

  private async executeRaw(sql: string, params: unknown[], options: Record<string, unknown>): Promise<any> {
    try {
      const res = await this.conn.execute(sql, params, options)
      this.lastUsedAt = Date.now()
      return res
    } catch (err) {
      this.markBroken(err)
      throw err
    }
  }

  private async rowsOf(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
    const res = await this.executeRaw(sql, params, { outFormat: this.dmdb.OUT_FORMAT_OBJECT })
    return (res.rows ?? []) as Array<Record<string, unknown>>
  }

  async defaultSchema(): Promise<string | undefined> {
    try {
      const rows = await this.rowsOf(`SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS s FROM dual`)
      const schema = textOf(rows[0], 's')
      if (schema) return schema.toUpperCase()
    } catch { /* fall back to CURRENT_USER */ }
    try {
      const rows = await this.rowsOf('SELECT USER AS s FROM dual')
      const schema = textOf(rows[0], 's')
      return schema ? schema.toUpperCase() : undefined
    } catch {
      return undefined
    }
  }

  async canonicalTableRef(target: TableRef): Promise<TableRef> {
    const schema = (target.schema || await this.defaultSchema() || '').toUpperCase()
    if (!schema) return { schema: target.schema, table: target.table.toUpperCase() }
    const rows = await this.rowsOf(
      `SELECT owner AS owner, table_name AS table_name FROM all_tables
         WHERE owner = UPPER(?) AND table_name = UPPER(?)
       UNION ALL
       SELECT owner AS owner, view_name AS table_name FROM all_views
         WHERE owner = UPPER(?) AND view_name = UPPER(?)`,
      [schema, target.table, schema, target.table],
    )
    const row = rows[0]
    if (row) return { schema: textOf(row, 'owner').toUpperCase(), table: textOf(row, 'table_name').toUpperCase() }
    return { schema, table: target.table.toUpperCase() }
  }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    try {
      if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
      const res = await this.executeRaw(
        applyRowLimit(statement.text, options.maxRows, 'Dameng'),
        [],
        {
          outFormat: this.dmdb.OUT_FORMAT_ARRAY,
          extendedMetaData: true,
          maxRows: options.maxRows + 1,
          autoCommit: Boolean(options.autoCommit) && !this.inTransaction,
        },
      )
      const columns = metaColumns(res)
      if (columns.length) {
        const rawRows = (res.rows ?? []) as unknown[][]
        const rows = rawRows.map(row => row.map(cellValue))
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
      if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
      // Accept both native `?` placeholders and Oracle-style `:pN` binds emitted by older callers.
      const positional = /:p\d+/.test(sql)
      const sqlText = positional ? sql.replace(/:p\d+/g, '?') : sql
      const res = await this.executeRaw(sqlText, params, {
        autoCommit: Boolean(options.autoCommit) && !this.inTransaction,
      })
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
       WHERE cons.constraint_type = 'P' AND cons.owner = ? AND cons.table_name = UPPER(?)
       ORDER BY cols.position`,
      [schema, target.table],
    )
    return rows.map(r => textOf(r, 'column_name'))
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (scope.length === 0) {
      let rows: Array<Record<string, unknown>>
      try {
        rows = await this.rowsOf('SELECT username AS name FROM all_users ORDER BY username')
      } catch {
        rows = await this.rowsOf('SELECT DISTINCT owner AS name FROM all_tables ORDER BY owner')
      }
      return rows
        .map(r => textOf(r, 'name'))
        .filter(name => name && !DAMENG_SYSTEM_SCHEMAS.includes(name.toUpperCase()))
        .map(name => ({ name, kind: 'schema' as const }))
    }
    if (scope.length === 1) {
      const rows = await this.rowsOf(
        `SELECT table_name AS name, 'table' AS kind FROM all_tables
           WHERE owner = UPPER(?) AND table_name NOT LIKE 'BIN$%'
         UNION ALL
         SELECT view_name AS name, 'view' AS kind FROM all_views WHERE owner = UPPER(?)
         ORDER BY 1`,
        [scope[0], scope[0]],
      )
      return rows.map(r => ({
        name: textOf(r, 'name'),
        kind: textOf(r, 'kind').toLowerCase() === 'view' ? 'view' as const : 'table' as const,
      }))
    }
    const rows = await this.rowsOf(
      `SELECT column_name AS name, data_type AS type FROM all_tab_columns
       WHERE owner = UPPER(?) AND table_name = UPPER(?) ORDER BY column_id`,
      [scope[0], scope[1]],
    )
    return rows.map(r => ({ name: textOf(r, 'name'), kind: 'column' as const, type: textOf(r, 'type') }))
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
      const colRows = await this.rowsOf(
        'SELECT column_name FROM all_tab_columns WHERE owner = ? AND table_name = ? ORDER BY column_id',
        [schema, table],
      )
      const cols = colRows.map(r => quoteIdent(textOf(r, 'column_name')))
      if (cols.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + cols.map(c => `CAST(${c} AS VARCHAR(4000)) LIKE ${bind(like)}`).join(' OR ') + ')')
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
      const cr = await this.executeRaw(
        `SELECT COUNT(*) AS c FROM ${qualified}${baseWhere.length ? ' WHERE ' + baseWhere.join(' AND ') : ''}`,
        baseParams,
        { outFormat: this.dmdb.OUT_FORMAT_ARRAY, maxRows: 1 },
      )
      totalRows = Number(((cr.rows as unknown[][] | undefined)?.[0]?.[0]) ?? 0)
    }
    const rowLimit = opts.offset !== undefined
      ? `OFFSET ${Math.max(0, Number(opts.offset) || 0)} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`
      : `FETCH FIRST ${limit + 1} ROWS ONLY`
    const sql = `SELECT * FROM ${qualified}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ${orderSql} ${rowLimit}`
    const res = await this.executeRaw(sql, params, {
      outFormat: this.dmdb.OUT_FORMAT_ARRAY,
      extendedMetaData: true,
    })
    const columns = metaColumns(res)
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

  private async ddlFromMetadata(kind: 'table' | 'view', schema: string, table: string): Promise<string> {
    try {
      const rows = await this.rowsOf(
        `SELECT DBMS_METADATA.GET_DDL(?, ?, ?) AS ddl FROM dual`,
        [kind === 'view' ? 'VIEW' : 'TABLE', table, schema],
      )
      const ddl = textOf(rows[0], 'ddl')
      if (ddl) return ddl
    } catch { /* fall back to DM specific helpers */ }
    if (kind === 'table') {
      try {
        const res = await this.executeRaw('CALL SP_TABLEDEF(?, ?)', [schema, table], {
          outFormat: this.dmdb.OUT_FORMAT_OBJECT,
        })
        const row = (res.rows as Array<Record<string, unknown>> | undefined)?.[0]
        if (row) {
          const key = pick(row, 'column_value') !== undefined ? 'column_value' : Object.keys(row)[0]
          const ddl = textOf(row, key)
          if (ddl) return ddl
        }
      } catch { /* fall back to catalog synthesis */ }
    } else {
      const rows = await this.rowsOf(
        'SELECT text AS ddl FROM all_views WHERE owner = ? AND view_name = ?',
        [schema, table],
      )
      const body = textOf(rows[0], 'ddl')
      if (body) return `CREATE OR REPLACE VIEW ${quoteIdent(schema)}.${quoteIdent(table)} AS ${body}`
    }
    return ''
  }

  /** Final fallback: build CREATE TABLE from all_tab_columns when DM metadata helpers are unavailable. */
  private async synthesizeTableDdl(schema: string, table: string): Promise<string> {
    const rows = await this.rowsOf(
      `SELECT column_name, data_type, data_length, char_length, data_precision, data_scale, nullable, data_default
       FROM all_tab_columns WHERE owner = ? AND table_name = ? ORDER BY column_id`,
      [schema, table],
    )
    if (!rows.length) return ''
    const lines = rows.map(row => {
      const name = textOf(row, 'column_name')
      const rawType = textOf(row, 'data_type')
      let type = rawType
      const upperType = rawType.toUpperCase()
      if (!type.includes('(')) {
        const charLen = Number(pick(row, 'char_length') ?? 0)
        const dataLen = Number(pick(row, 'data_length') ?? 0)
        const precision = pick(row, 'data_precision')
        const scale = pick(row, 'data_scale')
        if (/^(VARCHAR2?|NVARCHAR2?|CHAR|NCHAR|RAW|BINARY)$/.test(upperType)) {
          const len = charLen > 0 && !upperType.startsWith('RAW') ? charLen : dataLen
          if (len > 0) type += `(${len})`
        } else if (/^(NUMBER|NUMERIC|DECIMAL|DEC|FLOAT)$/.test(upperType) && precision !== undefined && precision !== null) {
          const p = Number(precision)
          const s = scale === undefined || scale === null ? undefined : Number(scale)
          if (p > 0) type += s && s > 0 ? `(${p},${s})` : `(${p})`
        }
      }
      const nullable = textOf(row, 'nullable').toUpperCase()
      const defaultExpr = textOf(row, 'data_default')
      let line = `  ${quoteIdent(name)} ${type}`
      if (defaultExpr) line += ` DEFAULT ${defaultExpr}`
      if (nullable === 'N') line += ' NOT NULL'
      return line
    })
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
    try {
      const kindRows = await this.rowsOf(
        `SELECT 'TABLE' AS kind FROM all_tables WHERE owner = UPPER(?) AND table_name = UPPER(?)
         UNION ALL
         SELECT 'VIEW' AS kind FROM all_views WHERE owner = UPPER(?) AND view_name = UPPER(?)`,
        [schema, table, schema, table],
      )
      const kindRow = kindRows[0]
      if (!kindRow) {
        return {
          ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'Dameng', durationMs: nowMs() - t0,
          error: { message: t('err.tableOrViewNotFound', { schema, table }) },
        }
      }
      const kind = textOf(kindRow, 'kind').toLowerCase() === 'view' ? 'view' : 'table'
      let ddlBody = await this.ddlFromMetadata(kind, schema, table).catch(() => '')
      if (!ddlBody && kind === 'table') {
        ddlBody = await this.synthesizeTableDdl(schema, table).catch(() => '')
      }
      if (!ddlBody) throw new Error(t('err.noCreateStatement', { schema, table }))
      const header = t('ddl.header', {
        dialect: 'Dameng', schema, table, viewSuffix: kind === 'view' ? t('ddl.viewSuffix') : '',
      })
      return { ddl: `${header}\n${ddlBody.trim().replace(/;\s*$/, '')};\n`, kind, dialect: 'Dameng', durationMs: nowMs() - t0 }
    } catch (err) {
      return {
        ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: 'Dameng',
        durationMs: nowMs() - t0, error: { message: errorOf(err).message },
      }
    }
  }

  async begin(): Promise<void> { this.inTransaction = true }
  async commit(): Promise<void> { await this.conn.commit(); this.inTransaction = false }
  async rollback(): Promise<void> { await this.conn.rollback(); this.inTransaction = false }
  async close(): Promise<void> {
    await this.conn.close().catch(() => {})
    await this.endpoint.close().catch(() => {})
  }
}

export class DamengDriver implements DataSourceDriver {
  readonly type = 'dameng'
  readonly label = '达梦 DM8'
  readonly category = '关系型'
  readonly badge = 'DM'
  readonly badgeClass = 'dameng'
  readonly description = '达梦 DM8，Oracle 兼容语法与 PL/SQL，支持 DBMS_METADATA 查看 DDL 与模式层级'
  readonly dialect = 'Dameng'
  readonly defaultPort = 5236
  readonly capabilities = { sql: true, transaction: true, schemaLevel: true, cancel: false, tableData: true, ddl: true }
  readonly fields = FIELDS

  private async connect(config: DataSourceConfig, secret: string | undefined, endpoint: ResolvedEndpoint | undefined) {
    const dmdb = await loadDameng()
    const opts = config.options ?? {}
    const attrs: Record<string, unknown> = {
      connectString: buildDamengConnectString(endpoint?.host ?? config.host, endpoint?.port ?? config.port),
      user: config.username || 'SYSDBA',
      password: secret ?? '',
      autoCommit: false,
      connectTimeout: Number(opts.connectTimeout ?? 10000),
      appName: 'dsh-db-client',
    }
    const schema = config.database?.trim()
    if (schema) attrs.schema = schema
    if (opts.sshTunnel) attrs.connectTimeout = Math.max(Number(opts.connectTimeout ?? 10000), 15000)
    const conn = await dmdb.getConnection(attrs)
    return { dmdb, conn }
  }

  async testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult> {
    const t0 = nowMs()
    let endpoint: ResolvedEndpoint | undefined
    let conn: any
    try {
      endpoint = await resolveEndpoint(config, context, Number(config.options?.connectTimeout ?? 10000))
      const loaded = await this.connect(config, secret, endpoint)
      conn = loaded.conn
      await conn.execute('SELECT 1 AS ok FROM dual')
      let version: string | undefined
      try {
        const res = await conn.execute('SELECT BANNER AS version FROM v$version', [], {
          outFormat: loaded.dmdb.OUT_FORMAT_OBJECT,
          maxRows: 1,
        })
        version = textOf((res.rows as Array<Record<string, unknown>> | undefined)?.[0], 'version') || undefined
      } catch { /* version query is optional */ }
      return { ok: true, version, latencyMs: nowMs() - t0 }
    } catch (err) {
      return { ok: false, latencyMs: nowMs() - t0, error: (err as Error).message }
    } finally {
      await conn?.close?.().catch?.(() => {})
      await endpoint?.close().catch(() => {})
    }
  }

  async openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession> {
    const endpoint = await resolveEndpoint(config, context, Number(config.options?.connectTimeout ?? 10000))
    try {
      const { dmdb, conn } = await this.connect(config, secret, endpoint)
      return new DamengSession(
        `s-${Date.now().toString(36)}`, config.id, this.type, true, dmdb, conn, endpoint,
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
