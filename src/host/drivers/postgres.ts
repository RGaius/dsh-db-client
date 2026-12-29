import { SQL_IDENT } from './ident.ts'
import pg from 'pg'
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
import { formatPostgresDdl, type PgColumn } from './ddl.ts'
import { normalizeColumnType } from './coltype.ts'
import { applyRowLimit } from './limit.ts'
import { buildTlsOptions, resolveEndpoint, type ResolvedEndpoint } from './net-options.ts'
import { t } from '../i18n.ts'

const IDENT = SQL_IDENT
function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalIdentifier', { name }))
  return `"${name}"`
}

const FIELDS: ConfigFieldSchema[] = [
  { key: 'name', label: '连接名称', type: 'text', section: '基础', required: true },
  { key: 'host', label: '主机', type: 'text', section: '基础', default: '127.0.0.1', required: true },
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 5432, required: true },
  { key: 'database', label: '数据库', type: 'text', section: '基础', default: 'postgres' },
  { key: 'username', label: '用户名', type: 'text', section: '认证', default: 'postgres' },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: '加密存储，建连时自动解密 · 可填 env(VAR)' },
  { key: 'ssl', label: '启用 SSL', type: 'checkbox', section: '高级', advanced: true },
  { key: 'tlsRejectUnauthorized', label: '校验证书', type: 'checkbox', section: '高级', advanced: true, default: true, when: v => Boolean(v.ssl) },
  { key: 'sslCaFile', label: 'CA 证书路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'sslCertFile', label: '客户端证书路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'sslKeyFile', label: '客户端私钥路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'sshTunnel', label: '启用 SSH 隧道', type: 'checkbox', section: '高级', advanced: true },
  { key: 'sshHost', label: '跳板机地址', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPort', label: '跳板机端口', type: 'number', section: '高级', advanced: true, default: 22, when: v => Boolean(v.sshTunnel) },
  { key: 'sshUsername', label: '跳板机用户名', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPassword', label: '跳板机密码', type: 'password', section: '高级', advanced: true, note: '加密存储，可留空改用私钥', when: v => Boolean(v.sshTunnel) },
  { key: 'sshPrivateKeyPath', label: '跳板机私钥路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshHostKeyFingerprint', label: '跳板机主机密钥指纹 (可选)', type: 'text', section: '高级', advanced: true, placeholder: 'SHA256:...', when: v => Boolean(v.sshTunnel) },
  { key: 'statementTimeout', label: '语句超时 (ms)', type: 'number', section: '高级', advanced: true, default: 30000 },
]

export function postgresFields(overrides: { port?: number; username?: string; database?: string } = {}): ConfigFieldSchema[] {
  return FIELDS.map(field => {
    if (field.key === 'port' && overrides.port !== undefined) return { ...field, default: overrides.port }
    if (field.key === 'username' && overrides.username !== undefined) return { ...field, default: overrides.username }
    if (field.key === 'database' && overrides.database !== undefined) return { ...field, default: overrides.database }
    return { ...field }
  })
}

export class PostgresSession implements DriverSession {
  inTransaction = false
  private brokenReasonText?: string
  private identityColumnsSupported?: boolean
  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    private readonly client: pg.Client,
    private readonly endpoint: ResolvedEndpoint,
    private readonly openAdminClient: () => Promise<pg.Client>,
    private readonly dialect: string = 'PostgreSQL',
  ) {
    // 服务端因空闲超时（57P05）等主动断开时会 emit 'error'；
    // 不监听会导致 Node 视为未捕获异常并终止整个 DSH 进程。
    this.client.on('error', err => {
      this.brokenReasonText = (err as Error).message
      this.inTransaction = false
    })
  }

  isBroken(): boolean { return this.brokenReasonText !== undefined }
  brokenReason(): string | undefined { return this.brokenReasonText }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = Date.now()
    try {
      if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
      const res = await this.client.query({
        text: applyRowLimit(statement.text, options.maxRows, this.dialect),
        rowMode: 'array',
        query_timeout: options.timeoutMs,
      } as unknown as pg.QueryArrayConfig) as unknown as {
        rows: unknown[][]
        fields?: pg.FieldDef[]
        rowCount: number | null
      }
      if (res.fields?.length) {
        const columns: Array<[string, string]> = res.fields.map(f => [f.name, normalizeColumnType(f.dataTypeID, this.dialect)])
        const rows = (res.rows as unknown[][]).map(row => row.map(v => v instanceof Date ? v.toISOString() : v))
        return {
          columns,
          rows: rows.slice(0, options.maxRows),
          truncated: rows.length > options.maxRows,
          durationMs: Date.now() - t0,
        }
      }
      return { affectedRows: res.rowCount ?? 0, durationMs: Date.now() - t0 }
    } catch (err) {
      const e = err as { code?: string; message: string }
      return { durationMs: Date.now() - t0, error: { code: e.code, message: e.message } }
    }
  }

  async execParams(sql: string, params: unknown[], options: RunOptions): Promise<ExecutionResult> {
    const t0 = Date.now()
    try {
      if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
      const res = await this.client.query({
        text: sql, values: params, rowMode: 'array', query_timeout: options.timeoutMs,
      } as unknown as pg.QueryArrayConfig) as unknown as { rowCount: number | null }
      return { affectedRows: res.rowCount ?? 0, durationMs: Date.now() - t0 }
    } catch (err) {
      const e = err as { code?: string; message: string }
      return { durationMs: Date.now() - t0, error: { code: e.code, message: e.message } }
    }
  }

  async getPrimaryKeyColumns(target: TableRef): Promise<string[]> {
    const schema = target.schema || 'public'
    // array_position(anyarray, anyelement) is PostgreSQL 9.5+; openGauss is 9.2-based,
    // so fetch indkey as text and order by the attribute positions in JS instead.
    const res = await this.client.query<{ column_name: string; attnum: number; indkey: string }>(
      `SELECT a.attname AS column_name, a.attnum AS attnum, i.indkey::text AS indkey
       FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
       JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE i.indisprimary AND c.relname = $1 AND n.nspname = $2`,
      [target.table, schema],
    )
    return res.rows
      .map(row => {
        const order = String(row.indkey ?? '').trim().split(/\s+/).indexOf(String(row.attnum))
        return { name: row.column_name, order: order < 0 ? Number.MAX_SAFE_INTEGER : order }
      })
      .sort((a, b) => a.order - b.order)
      .map(r => r.name)
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (scope.length === 0) {
      const res = await this.client.query(
        `SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('pg_catalog','information_schema') ORDER BY schema_name`,
      )
      return res.rows.map(r => ({ name: r.schema_name as string, kind: 'schema' }))
    }
    if (scope.length === 1) {
      const res = await this.client.query(
        `SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`,
        [scope[0]],
      )
      return res.rows.map(r => ({
        name: r.table_name as string,
        kind: r.table_type === 'VIEW' ? 'view' : 'table',
      }))
    }
    const res = await this.client.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [scope[0], scope[1]],
    )
    return res.rows.map(r => ({ name: r.column_name as string, kind: 'column', type: r.data_type as string }))
  }

  async readTableData(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const t0 = Date.now()
    const schema = target.schema || 'public'
    const limit = Math.max(1, Math.min(opts.limit, 500))
    const pkCols = await this.getPrimaryKeyColumns(target)
    const params: unknown[] = []
    const where: string[] = []
    let idx = 1
    for (const f of opts.filters ?? []) {
      const col = quoteIdent(f.column)
      if (f.op === 'like') { where.push(`${col} LIKE $${idx++}`); params.push(`%${f.value}%`) }
      else if (f.op === 'gt') { where.push(`${col} > $${idx++}`); params.push(f.value) }
      else if (f.op === 'lt') { where.push(`${col} < $${idx++}`); params.push(f.value) }
      else { where.push(`${col} = $${idx++}`); params.push(f.value) }
    }
    if (opts.search?.trim()) {
      const colRes = await this.client.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
        [schema, target.table],
      )
      const cols = colRes.rows.map(r => quoteIdent(r.column_name as string))
      if (cols.length) {
        const like = `%${opts.search.trim()}%`
        where.push('(' + cols.map(c => `${c}::text LIKE $${idx++}`).join(' OR ') + ')')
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
      if (vals.length === pkCols.length) {
        where.push(`(${pkCols.map(quoteIdent).join(', ')}) > (${pkCols.map(() => `$${idx++}`).join(', ')})`)
        params.push(...vals)
      }
    }

    const qualified = `${quoteIdent(schema)}.${quoteIdent(target.table)}`
    let totalRows: number | undefined
    if (opts.count) {
      const cr = await this.client.query(
        `SELECT COUNT(*) AS c FROM ${qualified}${baseWhere.length ? ' WHERE ' + baseWhere.join(' AND ') : ''}`,
        baseParams,
      )
      totalRows = Number(cr.rows[0]?.c ?? 0)
    }

    const limitParam = idx++
    params.push(limit + 1)
    let offsetSql = ''
    if (opts.offset !== undefined) {
      offsetSql = ` OFFSET $${idx++}`
      params.push(opts.offset)
    }
    const sql = `SELECT * FROM ${qualified}`
      + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
      + ` ${orderSql} LIMIT $${limitParam}${offsetSql}`
    const res = await this.client.query({ text: sql, values: params, rowMode: 'array' } as unknown as pg.QueryArrayConfig) as unknown as {
      rows: unknown[][]
      fields?: pg.FieldDef[]
    }
    const columns: Array<[string, string]> = (res.fields ?? []).map(f => [f.name, normalizeColumnType(f.dataTypeID, this.dialect)])
    const data = (res.rows as unknown[][]).map(row => row.map(v => v instanceof Date ? v.toISOString() : v))
    const hasMore = data.length > limit
    const page = hasMore ? data.slice(0, limit) : data
    const last = page[page.length - 1]
    const nextCursor = cursorMode && last
      ? pkCols.map(pk => last[columns.findIndex(([n]) => n === pk)])
      : undefined
    return {
      columns, rows: page, hasMore, nextCursor, totalRows,
      editable: pkCols.length ? { schema, table: target.table, primaryKeys: pkCols } : undefined,
      truncated: opts.limit > 500, durationMs: Date.now() - t0,
    }
  }

  private async queryColumnRows(schema: string, table: string): Promise<Array<{
    attname: string; data_type: string; attnotnull: boolean
    attidentity: string | null; attgenerated: string | null
    default_expr: string | null; comment: string | null
  }>> {
    const modern = this.identityColumnsSupported !== false
    const identityExpr = modern ? 'a.attidentity' : "''::text AS attidentity"
    const generatedExpr = modern ? 'a.attgenerated' : "''::text AS attgenerated"
    const sql = `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS data_type,
              a.attnotnull, ${identityExpr}, ${generatedExpr},
              pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
              col_description(c.oid, a.attnum) AS comment
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`
    try {
      const res = await this.client.query<{
        attname: string; data_type: string; attnotnull: boolean
        attidentity: string | null; attgenerated: string | null
        default_expr: string | null; comment: string | null
      }>(sql, [schema, table])
      this.identityColumnsSupported = modern
      return res.rows
    } catch (err) {
      const e = err as { code?: string; message?: string }
      // openGauss/GaussDB (PostgreSQL 9.2内核) 没有 attidentity/attgenerated 列
      const missingIdentity = modern
        && (e.code === '42703' || /attidentity|attgenerated/i.test(e.message ?? ''))
      if (!missingIdentity) throw err
      this.identityColumnsSupported = false
      return this.queryColumnRows(schema, table)
    }
  }

  private async fetchViewDef(schema: string, table: string): Promise<string | null> {
    for (const call of ['pg_get_viewdef(c.oid, true)', 'pg_get_viewdef(c.oid)']) {
      try {
        const v = await this.client.query<{ definition: string }>(
          `SELECT ${call} AS definition
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2`,
          [schema, table],
        )
        if (v.rows[0]?.definition) return v.rows[0].definition
      } catch { /* older server may not accept the pretty boolean */ }
    }
    return null
  }

  private async fetchConstraints(schema: string, table: string): Promise<Array<{ conname: string; contype: string; def: string }>> {
    for (const call of ['pg_get_constraintdef(con.oid, true)', 'pg_get_constraintdef(con.oid)']) {
      try {
        const res = await this.client.query<{ conname: string; contype: string; def: string }>(
          `SELECT con.conname, con.contype, ${call} AS def
           FROM pg_constraint con
           JOIN pg_class c ON c.oid = con.conrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2
           ORDER BY con.contype, con.conname`,
          [schema, table],
        )
        return res.rows
      } catch { /* fall back to single-argument form */ }
    }
    return []
  }

  private async fetchIndexes(schema: string, table: string): Promise<Array<{ indexname: string; indexdef: string }>> {
    try {
      const res = await this.client.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`,
        [schema, table],
      )
      return res.rows
    } catch {
      return []
    }
  }

  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    const t0 = Date.now()
    const schema = target.schema || 'public'
    const dialect = this.dialect
    if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
    const rel = await this.client.query<{ relkind: string; comment: string | null }>(
      `SELECT c.relkind, obj_description(c.oid, 'pg_class') AS comment
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, target.table],
    )
    if (!rel.rows.length) {
      return {
        ddl: '', kind: target.kind === 'view' ? 'view' : 'table', dialect,
        durationMs: Date.now() - t0,
        error: { message: t('err.tableOrViewNotFound', { schema, table: target.table }) },
      }
    }
    const relkind = rel.rows[0].relkind
    const kind: 'table' | 'view' = relkind === 'v' || relkind === 'm' ? 'view' : 'table'
    const colRows = await this.queryColumnRows(schema, target.table)
    const columns: PgColumn[] = colRows.map(r => ({
      name: r.attname, dataType: r.data_type, notNull: r.attnotnull,
      identity: r.attidentity ?? '', generated: r.attgenerated ?? '',
      defaultExpr: r.default_expr, comment: r.comment,
    }))
    const viewDef = kind === 'view' ? await this.fetchViewDef(schema, target.table) : null
    const [constraintRows, indexRows] = await Promise.all([
      this.fetchConstraints(schema, target.table),
      this.fetchIndexes(schema, target.table),
    ])
    const ddl = formatPostgresDdl({
      schema, table: target.table, relkind, comment: rel.rows[0].comment, viewDef,
      columns,
      constraints: constraintRows.map(r => ({ name: r.conname, contype: r.contype, def: r.def })),
      indexes: indexRows.map(r => ({ name: r.indexname, def: r.indexdef })),
      dialectLabel: dialect,
    })
    return { ddl, kind, dialect, durationMs: Date.now() - t0 }
  }

  async begin(): Promise<void> { await this.client.query('BEGIN'); this.inTransaction = true }
  async commit(): Promise<void> { await this.client.query('COMMIT'); this.inTransaction = false }
  async rollback(): Promise<void> { await this.client.query('ROLLBACK'); this.inTransaction = false }
  async kill(): Promise<void> {
    const pid = (this.client as unknown as { processID?: number }).processID
    if (!pid) return
    const admin = await this.openAdminClient()
    try {
      await admin.query('SELECT pg_cancel_backend($1)', [pid])
    } finally {
      await admin.end().catch(() => {})
    }
  }
  async close(): Promise<void> {
    await this.client.end().catch(() => {})
    await this.endpoint.close().catch(() => {})
  }
}

export class PostgresDriver implements DataSourceDriver {
  readonly type: string = 'postgresql'
  readonly label: string = 'PostgreSQL'
  readonly category = '关系型'
  readonly badge: string = 'PG'
  readonly badgeClass: string = 'pg'
  readonly description: string = 'PostgreSQL 12+，支持 schema 层级、JSONB 与 $$ 函数体'
  readonly dialect: string = 'PostgreSQL'
  readonly defaultPort: number = 5432
  readonly capabilities = { sql: true, transaction: true, schemaLevel: true, cancel: true, tableData: true, ddl: true }
  readonly fields: ConfigFieldSchema[] = FIELDS

  /** PostgreSQL-protocol compatible drivers override this to swap the client module. */
  protected async loadPgModule(): Promise<any> { return pg }

  private clientConfig(config: DataSourceConfig, secret?: string, endpoint?: ResolvedEndpoint): pg.ClientConfig {
    const opts = config.options ?? {}
    return {
      host: endpoint?.host ?? config.host,
      port: endpoint?.port ?? config.port,
      user: config.username || 'postgres',
      password: secret,
      database: config.database || 'postgres',
      ssl: buildTlsOptions(opts, Boolean(opts.ssl)),
      connectionTimeoutMillis: Number(opts.statementTimeout ?? 10000),
      query_timeout: Number(opts.statementTimeout ?? 30000),
    }
  }

  async testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult> {
    const t0 = Date.now()
    let endpoint: ResolvedEndpoint | undefined
    let client: any
    try {
      const pgLib = await this.loadPgModule()
      endpoint = await resolveEndpoint(config, context, Number(config.options?.statementTimeout ?? 10000))
      client = new pgLib.Client(this.clientConfig(config, secret, endpoint))
      client.on('error', () => {}) // 避免临时连接的异步 error 事件变成未捕获异常
      await client.connect()
      const res = await client.query('SELECT VERSION() AS version')
      const versionRow = res.rows?.[0] as Record<string, unknown> | undefined
      const version = versionRow?.version ?? versionRow?.VERSION
      return { ok: true, version: version === undefined ? undefined : String(version), latencyMs: Date.now() - t0 }
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, error: (err as Error).message }
    } finally {
      await client?.end().catch(() => {})
      await endpoint?.close().catch(() => {})
    }
  }

  async openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession> {
    const pgLib = await this.loadPgModule()
    const endpoint = await resolveEndpoint(config, context, Number(config.options?.statementTimeout ?? 10000))
    try {
      const client = new pgLib.Client(this.clientConfig(config, secret, endpoint)) as pg.Client
      await client.connect()
      return new PostgresSession(
        `s-${Date.now().toString(36)}`, config.id, this.type, true, client, endpoint,
        async () => {
          const admin = new pgLib.Client(this.clientConfig(config, secret, endpoint))
          admin.on('error', () => {})
          await admin.connect()
          return admin
        },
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
