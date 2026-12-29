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

const IDENT = SQL_IDENT

/**
 * MySQL 8 的 information_schema 查询保留列名原始大写（TABLE_NAME 等），
 * 与 MariaDB / MySQL 5.7 的小写标签不同。统一大小写不敏感取值。
 */
function fieldOf(row: Record<string, unknown>, name: string): string | undefined {
  const direct = row[name]
  if (direct !== undefined && direct !== null) return String(direct)
  const key = Object.keys(row).find(k => k.toLowerCase() === name.toLowerCase())
  const value = key ? row[key] : undefined
  return value === undefined || value === null ? undefined : String(value)
}
function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalIdentifier', { name }))
  return `\`${name}\``
}

function nowMs(): number { return Date.now() }

const FIELDS: ConfigFieldSchema[] = [
  { key: 'name', label: '连接名称', type: 'text', section: '基础', required: true },
  { key: 'host', label: '主机', type: 'text', section: '基础', default: '127.0.0.1', required: true },
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 3306, required: true },
  { key: 'database', label: '数据库', type: 'text', section: '基础' },
  { key: 'username', label: '用户名', type: 'text', section: '认证', default: 'root' },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: '加密存储，建连时自动解密 · 可填 env(VAR)' },
  { key: 'ssl', label: '启用 SSL', type: 'checkbox', section: '高级', advanced: true },
  { key: 'tlsRejectUnauthorized', label: '校验证书', type: 'checkbox', section: '高级', advanced: true, default: true, when: v => Boolean(v.ssl) },
  { key: 'sslCaFile', label: 'CA 证书路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'sslCertFile', label: '客户端证书路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'sslKeyFile', label: '客户端私钥路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'allowPublicKeyRetrieval', label: '允许获取服务器公钥', type: 'checkbox', section: '高级', advanced: true, note: 'MySQL 8 caching_sha2_password 非 TLS 连接需要；仅在可信网络开启' },
  { key: 'sshTunnel', label: '启用 SSH 隧道', type: 'checkbox', section: '高级', advanced: true },
  { key: 'sshHost', label: '跳板机地址', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPort', label: '跳板机端口', type: 'number', section: '高级', advanced: true, default: 22, when: v => Boolean(v.sshTunnel) },
  { key: 'sshUsername', label: '跳板机用户名', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPassword', label: '跳板机密码', type: 'password', section: '高级', advanced: true, note: '加密存储，可留空改用私钥', when: v => Boolean(v.sshTunnel) },
  { key: 'sshPrivateKeyPath', label: '跳板机私钥路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshHostKeyFingerprint', label: '跳板机主机密钥指纹 (可选)', type: 'text', section: '高级', advanced: true, placeholder: 'SHA256:...', when: v => Boolean(v.sshTunnel) },
  { key: 'connectTimeout', label: '连接超时 (ms)', type: 'number', section: '高级', advanced: true, default: 10000 },
]

export function mysqlFields(overrides: { port?: number; username?: string; database?: string } = {}): ConfigFieldSchema[] {
  return FIELDS.map(field => {
    if (field.key === 'port' && overrides.port !== undefined) return { ...field, default: overrides.port }
    if (field.key === 'username' && overrides.username !== undefined) return { ...field, default: overrides.username }
    if (field.key === 'database' && overrides.database !== undefined) return { ...field, default: overrides.database }
    return { ...field }
  })
}

export class MysqlSession implements DriverSession {
  inTransaction = false
  private brokenReasonText?: string
  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    private readonly conn: mysql.Connection,
    private readonly endpoint: ResolvedEndpoint,
    private readonly openAdminConn: () => Promise<mysql.Connection>,
    private readonly dialect: string = 'MySQL',
  ) {
    // 服务端断开（如 wait_timeout）时避免未处理的 error 事件终止进程
    this.conn.on('error', err => {
      this.brokenReasonText = (err as Error).message
      this.inTransaction = false
    })
  }

  isBroken(): boolean { return this.brokenReasonText !== undefined }
  brokenReason(): string | undefined { return this.brokenReasonText }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    try {
      if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
      const [rows, fields] = await this.conn.query({
        sql: applyRowLimit(statement.text, options.maxRows, this.dialect),
        timeout: options.timeoutMs,
      })
      if (Array.isArray(rows) && fields && fields.length) {
        const columns: Array<[string, string]> = fields.map(f => [f.name, normalizeColumnType(f.type, this.dialect)])
        const data = rows.map(r => columns.map(([name]) => {
          const v = (r as Record<string, unknown>)[name]
          return v instanceof Date ? v.toISOString() : v
        }))
        return {
          columns,
          rows: data.slice(0, options.maxRows),
          truncated: data.length > options.maxRows,
          durationMs: nowMs() - t0,
        }
      }
      const ok = rows as mysql.ResultSetHeader
      return { affectedRows: ok.affectedRows ?? 0, durationMs: nowMs() - t0 }
    } catch (err) {
      const e = err as { code?: string; message: string; sqlState?: string }
      return { durationMs: nowMs() - t0, error: { code: e.code, message: e.message, sqlState: e.sqlState } }
    }
  }

  async execParams(sql: string, params: unknown[], options: RunOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    try {
      if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
      const [rows] = await this.conn.query({ sql, timeout: options.timeoutMs }, params)
      return { affectedRows: (rows as mysql.ResultSetHeader).affectedRows ?? 0, durationMs: nowMs() - t0 }
    } catch (err) {
      const e = err as { code?: string; message: string; sqlState?: string }
      return { durationMs: nowMs() - t0, error: { code: e.code, message: e.message, sqlState: e.sqlState } }
    }
  }

  async getPrimaryKeyColumns(target: TableRef): Promise<string[]> {
    if (!target.schema) return []
    const [rows] = await this.conn.query(
      `SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_key = 'PRI' ORDER BY ordinal_position`,
      [target.schema, target.table],
    )
    return (rows as Array<Record<string, unknown>>)
      .map(r => fieldOf(r, 'column_name'))
      .filter((name): name is string => Boolean(name))
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (scope.length === 0) {
      const [rows] = await this.conn.query('SHOW DATABASES')
      return (rows as Array<Record<string, string>>).map(r => ({
        name: Object.values(r)[0], kind: 'database',
      }))
    }
    if (scope.length === 1) {
      const [rows] = await this.conn.query(
        'SELECT table_name AS table_name, table_type AS table_type FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name',
        [scope[0]],
      )
      return (rows as Array<Record<string, unknown>>).map(r => ({
        name: fieldOf(r, 'table_name') ?? '',
        kind: fieldOf(r, 'table_type') === 'VIEW' ? 'view' : 'table',
      }))
    }
    const [rows] = await this.conn.query(
      'SELECT column_name AS column_name, data_type AS data_type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
      [scope[0], scope[1]],
    )
    return (rows as Array<Record<string, unknown>>).map(r => ({
      name: fieldOf(r, 'column_name') ?? '', kind: 'column', type: fieldOf(r, 'data_type'),
    }))
  }

  async readTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const t0 = nowMs()
    const db = target.schema
    if (!db) throw new Error(t('err.mysqlNeedDb'))
    const table = quoteIdent(target.table)
    const qualified = `${quoteIdent(db)}.${table}`
    const limit = Math.max(1, Math.min(opts.limit, 500))

    const pkCols = await this.getPrimaryKeyColumns(target)
    const params: unknown[] = []
    const where: string[] = []
    for (const f of opts.filters ?? []) {
      const col = quoteIdent(f.column)
      if (f.op === 'like') { where.push(`${col} LIKE ?`); params.push(`%${f.value}%`) }
      else if (f.op === 'gt') { where.push(`${col} > ?`); params.push(f.value) }
      else if (f.op === 'lt') { where.push(`${col} < ?`); params.push(f.value) }
      else { where.push(`${col} = ?`); params.push(f.value) }
    }
    if (opts.search?.trim()) {
      const [colRows] = await this.conn.query(
        'SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
        [db, target.table],
      )
      const cols = (colRows as Array<Record<string, unknown>>)
        .map(r => fieldOf(r, 'column_name'))
        .filter((name): name is string => Boolean(name))
        .map(name => quoteIdent(name))
      if (cols.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + cols.map(c => `CAST(${c} AS CHAR) LIKE ?`).join(' OR ') + ')')
        params.push(...cols.map(() => like))
      }
    }
    const hasCustomOrder = Boolean(opts.orderBy?.length)
    const orderSql = hasCustomOrder
      ? 'ORDER BY ' + opts.orderBy!.map(o => `${quoteIdent(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
      : pkCols.length ? 'ORDER BY ' + pkCols.map(c => quoteIdent(c)).join(', ') + ' ASC' : ''

    const baseWhere = [...where]
    const baseParams = [...params]
    const cursorMode = pkCols.length > 0 && !hasCustomOrder && opts.offset === undefined
    if (cursorMode && opts.cursor !== undefined && opts.cursor !== null) {
      const vals = Array.isArray(opts.cursor) ? opts.cursor : [opts.cursor]
      if (vals.length === pkCols.length && vals.length > 0) {
        // MySQL 5.7 lacks row-constructor comparison `(pk1, pk2) > (?, ?)`;
        // expand into OR branches that work on both 5.7 and 8.0+.
        const branches: string[] = []
        for (let k = 0; k < pkCols.length; k++) {
          const parts: string[] = []
          for (let j = 0; j < k; j++) {
            parts.push(`${quoteIdent(pkCols[j])} = ?`)
            params.push(vals[j])
          }
          parts.push(`${quoteIdent(pkCols[k])} > ?`)
          params.push(vals[k])
          branches.push(`(${parts.join(' AND ')})`)
        }
        where.push(`(${branches.join(' OR ')})`)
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
    const columns: Array<[string, string]> = (fields ?? []).map(f => [f.name, normalizeColumnType(f.type, this.dialect)])
    const data = (rows as Array<Record<string, unknown>>).map(r => columns.map(([name]) => {
      const v = r[name]
      return v instanceof Date ? v.toISOString() : v
    }))
    const hasMore = data.length > limit
    const page = hasMore ? data.slice(0, limit) : data
    const last = page[page.length - 1]
    const nextCursor = cursorMode && last
      ? pkCols.map(pk => last[columns.findIndex(([n]) => n === pk)])
      : undefined
    return {
      columns,
      rows: page,
      hasMore,
      nextCursor,
      totalRows,
      editable: pkCols.length ? { schema: db, table: target.table, primaryKeys: pkCols } : undefined,
      truncated: opts.limit > 500,
      durationMs: nowMs() - t0,
    }
  }

  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    const t0 = nowMs()
    if (!target.schema) {
      return { ddl: '', kind: 'table', dialect: this.dialect, durationMs: nowMs() - t0, error: { message: t('err.mysqlDdlNeedDb') } }
    }
    if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
    const typeRows = await this.conn.query(
      'SELECT table_type AS table_type FROM information_schema.tables WHERE table_schema = ? AND table_name = ?',
      [target.schema, target.table],
    ) as unknown as [Array<Record<string, unknown>>, unknown]
    const tableType = fieldOf(typeRows[0][0] ?? {}, 'table_type')
    if (!tableType) {
      return {
        ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect: this.dialect,
        durationMs: nowMs() - t0,
        error: { message: t('err.tableOrViewNotFound', { schema: target.schema, table: target.table }) },
      }
    }
    const kind: 'table' | 'view' = tableType === 'VIEW' ? 'view' : 'table'
    const qualified = `${quoteIdent(target.schema)}.${quoteIdent(target.table)}`
    const [rows] = await this.conn.query(`SHOW CREATE ${kind === 'view' ? 'VIEW' : 'TABLE'} ${qualified}`) as unknown as [
      Array<Record<string, unknown>>, unknown,
    ]
    const row = rows[0] ?? {}
    const wanted = kind === 'view' ? 'Create View' : 'Create Table'
    const ddlBody = Object.entries(row).find(([k]) => k.toLowerCase() === wanted.toLowerCase())?.[1]
      ?? Object.values(row).find(v => typeof v === 'string' && /^CREATE /i.test(v))
    if (typeof ddlBody !== 'string') {
      return {
        ddl: '', kind, dialect: this.dialect, durationMs: nowMs() - t0,
        error: { message: t('err.noCreateStatement', { schema: target.schema, table: target.table }) },
      }
    }
    const header = t('ddl.header', {
      dialect: this.dialect,
      schema: target.schema,
      table: target.table,
      viewSuffix: kind === 'view' ? t('ddl.viewSuffix') : '',
    })
    return { ddl: `${header}\n${ddlBody.trim().replace(/;\s*$/, '')};\n`, kind, dialect: this.dialect, durationMs: nowMs() - t0 }
  }

  async begin(): Promise<void> { await this.conn.query('BEGIN'); this.inTransaction = true }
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

export class MysqlDriver implements DataSourceDriver {
  readonly type: string = 'mysql'
  readonly label: string = 'MySQL'
  readonly category = '关系型'
  readonly badge: string = 'SQL'
  readonly badgeClass: string = 'mysql'
  readonly description: string = 'MySQL 5.7+ / MariaDB，支持 DELIMITER、事务与 information_schema 元数据'
  readonly dialect: string = 'MySQL'
  readonly defaultPort: number = 3306
  readonly capabilities = { sql: true, transaction: true, schemaLevel: false, cancel: true, tableData: true, ddl: true }
  readonly fields: ConfigFieldSchema[] = FIELDS

  private connectionOptions(config: DataSourceConfig, secret?: string, endpoint?: ResolvedEndpoint) {
    const opts = config.options ?? {}
    return {
      host: endpoint?.host ?? config.host,
      port: endpoint?.port ?? config.port,
      user: config.username || 'root',
      password: secret,
      database: config.database,
      ssl: buildTlsOptions(opts, Boolean(opts.ssl)),
      allowPublicKeyRetrieval: Boolean(opts.allowPublicKeyRetrieval),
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
      const [rows] = await conn.query('SELECT VERSION() AS version')
      const version = (rows as Array<{ version: string }>)[0]?.version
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
    try {
      const conn = await mysql.createConnection(this.connectionOptions(config, secret, endpoint))
      return new MysqlSession(
        `s-${Date.now().toString(36)}`, config.id, this.type, true, conn, endpoint,
        () => mysql.createConnection({ ...this.connectionOptions(config, secret, endpoint), database: undefined }),
        this.dialect,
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
