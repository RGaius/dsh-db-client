import { createHash } from 'node:crypto'
import type {
  DataSourceConfig,
  ExecutionResult,
  MetadataNode,
  RiskAssessment,
  Statement,
  StatementStatus,
  TableDataOptions,
  TableDdlResult,
  TableRef,
  DbClientConfig,
} from '../../shared/types.ts'
import type { DriverRegistry } from '../drivers/registry.ts'
import type { DriverContext, DriverSession } from '../drivers/types.ts'
import { splitStatements } from '../parser/splitter.ts'
import { assessRisk } from '../parser/risk.ts'
import { isReadOnlyStatement } from '../parser/read-only.ts'
import { ensurePgParserReady } from '../parser/pg-ast.ts'
import { detectEditableSelect } from '../parser/editable.ts'
import { buildRowMutation, type RowMutationAction } from '../parser/row-mutation.ts'
import { envRefName, type DataSourceService } from './datasource.ts'
import { MetadataCache } from './metadata-cache.ts'
import { ConfirmTokenService, type ConfirmBinding } from './confirm-token.ts'
import type { AuditService } from './audit.ts'
import { localize, t } from '../i18n.ts'

export interface ExecRequest {
  consoleId: string
  connectionId: string
  sql: string
  autoCommit?: boolean
  /** 高危确认一次性令牌，必须绑定 (connectionId, consoleId, sqlHash) */
  confirmToken?: string
  /** 默认 true：任一语句失败即中断后续语句；false 则继续执行剩余语句 */
  stopOnError?: boolean
}

export interface ExecResponse {
  results: ExecutionResult[]
  risks: RiskAssessment[]
  statements: StatementStatus[]
  blocked: boolean
  blockReason?: string
  blockedStatement?: number
  needsConfirm?: boolean
  confirmToken?: string
  txActive?: boolean
}

export interface RowMutationRequest {
  consoleId: string
  connectionId: string
  action: RowMutationAction
  schema: string
  table: string
  values?: Record<string, unknown>
  keyValues?: Record<string, unknown>
}

export class QueryEngine {
  private readonly sessions = new Map<string, DriverSession>()
  private readonly activeRuns = new Map<string, AbortController>()
  readonly confirmTokens = new ConfirmTokenService()

  constructor(
    private readonly datasources: DataSourceService,
    private readonly registry: DriverRegistry,
    private readonly cache: MetadataCache,
    private readonly audit: AuditService,
    private readonly config: DbClientConfig,
  ) {}

  async openConsoleSession(consoleId: string, connectionId: string): Promise<DriverSession> {
    const existing = this.sessions.get(consoleId)
    if (existing && existing.connectionId === connectionId && !existing.isBroken?.()) {
      if (!existing.verifyAlive || await existing.verifyAlive().catch(() => false)) return existing
    }
    if (existing) await this.closeConsoleSession(consoleId)
    const config = this.datasources.requireConnection(connectionId)
    const driver = this.registry.require(config.type)
    const session = await driver.openSession(config, this.requireSecret(config), this.driverContext())
    this.sessions.set(consoleId, session)
    return session
  }

  private driverContext(): DriverContext {
    return { resolveRef: ref => this.datasources.resolveRef(ref) }
  }

  async closeConsoleSession(consoleId: string): Promise<void> {
    this.activeRuns.get(consoleId)?.abort()
    this.activeRuns.delete(consoleId)
    const session = this.sessions.get(consoleId)
    if (!session) return
    if (session.inTransaction) await session.rollback().catch(() => {})
    await session.close().catch(() => {})
    this.sessions.delete(consoleId)
  }

  getSession(consoleId: string): DriverSession {
    const s = this.sessions.get(consoleId)
    if (!s) throw new Error(t('err.sessionNotFound', { consoleId }))
    if (s.isBroken?.()) {
      throw new Error(t('err.sessionBroken', { reason: s.brokenReason?.() ?? t('err.physicalConnectionLost') }))
    }
    return s
  }

  async testConnection(connectionId: string) {
    const config = this.datasources.requireConnection(connectionId)
    const driver = this.registry.require(config.type)
    return driver.testConnection(config, this.datasources.secretOf(config), this.driverContext())
  }

  /** 连接声明了凭据引用但解析不出时，提前给出明确提示，避免底层 SASL 之类含糊报错 */
  private requireSecret(config: DataSourceConfig): string | undefined {
    const secret = this.datasources.secretOf(config)
    if (secret === undefined && config.passwordRef) {
      const name = envRefName(config.passwordRef) ?? config.passwordRef
      throw new Error(t('err.credentialUnresolved', { name }))
    }
    return secret
  }

  /** 该数据源下当前活跃的会话 key（含共享元数据会话与控制台会话） */
  private sessionKeysOf(connectionId: string): string[] {
    return [...this.sessions.entries()]
      .filter(([, s]) => s.connectionId === connectionId)
      .map(([key]) => key)
  }

  connectionState(connectionId: string): { connected: boolean; sessionCount: number } {
    const keys = this.sessionKeysOf(connectionId).filter(k => !this.sessions.get(k)?.isBroken?.())
    return { connected: keys.length > 0, sessionCount: keys.length }
  }

  /** 主动建立/刷新连接：复用共享会话；失败时返回可展示的错误 */
  async connect(connectionId: string): Promise<{ ok: boolean; connected: boolean; latencyMs: number; error?: string }> {
    const t0 = Date.now()
    try {
      await this.ensureSharedSession(connectionId, connectionId)
      return { ok: true, connected: true, latencyMs: Date.now() - t0 }
    } catch (err) {
      return { ok: false, connected: false, latencyMs: Date.now() - t0, error: (err as Error).message }
    }
  }

  /** 断开数据源：关闭其全部物理会话并失效元数据缓存 */
  async disconnect(connectionId: string): Promise<{ ok: boolean; closed: number }> {
    const keys = this.sessionKeysOf(connectionId)
    for (const key of keys) await this.closeConsoleSession(key)
    await this.cache.invalidateDs(connectionId)
    return { ok: true, closed: keys.length }
  }

  async metadata(connectionId: string, scope: string[] = [], force = false): Promise<MetadataNode[]> {
    const config = this.datasources.requireConnection(connectionId)
    const driver = this.registry.require(config.type)
    const fp = MetadataCache.fingerprint(config)
    const session = await this.ensureSharedSession(connectionId, config.id)
    const key = scope.length === 0
      ? MetadataCache.keyDs(connectionId, fp)
      : scope.length === 1
        ? MetadataCache.keyDb(connectionId, scope[0], fp)
        : MetadataCache.keyCols(connectionId, scope[0], scope[1], fp)
    return this.cache.get(key, () => driver.getMetadata(session, scope), fp, force)
  }

  async invalidateMetadata(connectionId: string, level: 'ds' | 'db' | 'table', db?: string, table?: string): Promise<number> {
    if (level === 'ds') return this.cache.invalidateDs(connectionId)
    if (level === 'db' && db) return this.cache.invalidateDb(connectionId, db)
    if (db && table) return this.cache.invalidateTable(connectionId, db, table)
    return 0
  }

  cacheInfo() {
    return { stats: { ...this.cache.stats }, entries: this.cache.info() }
  }

  /** 取消正在执行的 console 语句：触发 AbortSignal 并下发驱动级 KILL / pg_cancel_backend */
  async cancel(consoleId: string): Promise<{ cancelled: boolean }> {
    const active = this.activeRuns.get(consoleId)
    if (active) {
      active.abort()
      return { cancelled: true }
    }
    const session = this.sessions.get(consoleId)
    if (session?.kill) {
      await session.kill().catch(() => {})
      return { cancelled: true }
    }
    return { cancelled: false }
  }

  async exec(req: ExecRequest): Promise<ExecResponse> {
    const config = this.datasources.requireConnection(req.connectionId)
    const group = this.datasources.groupOf(config)
    const session = await this.openConsoleSession(req.consoleId, req.connectionId)
    const driver = this.registry.require(config.type)
    const dialect = driver.resolveDialect?.(config) ?? driver.dialect
    if (dialect === 'PostgreSQL' || dialect === 'Kingbase' || dialect === 'openGauss') await ensurePgParserReady()
    const statements = splitStatements(req.sql, dialect).slice(0, this.config.maxStatements)
    const risks = statements.map(s => assessRisk(s.text, dialect))

    // Read-only policy applies to every statement individually, not just the script prefix.
    const readOnlyIdx = group.readOnly
      ? statements.findIndex(s => !isReadOnlyStatement(s.text, dialect))
      : -1
    if (readOnlyIdx >= 0) {
      return {
        results: [], risks, statements: [], blocked: true,
        blockedStatement: statements[readOnlyIdx].startLine,
        blockReason: t('err.readOnlyGroup', { name: localize(group.name) }),
      }
    }

    const high = risks.find(r => r.level === 'high')
    const binding: ConfirmBinding = {
      connectionId: req.connectionId,
      consoleId: req.consoleId,
      hash: ConfirmTokenService.sqlHash(req.sql, req.connectionId, req.consoleId),
    }
    if (high) {
      if (!this.confirmTokens.consume(req.confirmToken, binding)) {
        this.audit.append({
          connectionId: config.id, connectionName: config.name, groupEnv: group.env,
          sql: req.sql, statementHash: binding.hash, risk: 'high',
          outcome: 'cancelled', confirmed: false, durationMs: 0,
          detail: t('msg.confirmTokenInvalid'),
        })
        return {
          results: [], risks, statements: [], blocked: true, needsConfirm: true,
          confirmToken: this.confirmTokens.issue(binding),
          blockReason: t('err.highRiskConfirm', { reason: high.reason }),
        }
      }
    }
    const tokenDigest = high && req.confirmToken
      ? createHash('sha256').update(req.confirmToken).digest('hex')
      : undefined

    // Manual (autoCommit=false) mode opens an explicit transaction on first statement.
    if (req.autoCommit === false && !session.inTransaction && driver.capabilities.transaction) {
      await session.begin()
    }

    const controller = new AbortController()
    const onAbort = () => { void session.kill?.().catch(() => {}) }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    this.activeRuns.set(req.consoleId, controller)
    const stopOnError = req.stopOnError !== false
    const results: ExecutionResult[] = []
    const statuses: StatementStatus[] = []
    let aborted = false
    let editableSchema: string | undefined
    let editableSchemaResolved = false
    try {
      for (let idx = 0; idx < statements.length; idx++) {
        const stmt = statements[idx]
        if (aborted || controller.signal.aborted) {
          statuses.push({ index: idx, startLine: stmt.startLine, endLine: stmt.endLine, text: stmt.text, status: 'skipped' })
          continue
        }
        const res = await session.exec(stmt, {
          maxRows: this.config.maxRows,
          timeoutMs: this.config.timeoutMs,
          autoCommit: req.autoCommit ?? session.autoCommit,
          signal: controller.signal,
        })
        if (!res.error && res.columns?.length) {
          try {
            if (!editableSchemaResolved) {
              editableSchemaResolved = true
              editableSchema = (await session.defaultSchema?.().catch(() => undefined)) || config.database || 'public'
            }
            const found = detectEditableSelect(stmt.text, editableSchema)
            let target = found
            if (found && session.canonicalTableRef) {
              const canon = await session.canonicalTableRef(found).catch(() => found)
              if (canon && canon.schema) target = { schema: canon.schema, table: canon.table }
            }
            if (target) {
              const cols = await driver.getMetadata(session, [target.schema, target.table])
              const allowed = new Set(cols.filter(n => n.kind === 'column').map(n => n.name))
              if (res.columns.every(([name]) => allowed.has(name))) {
                const pks = await driver.getPrimaryKeyColumns?.(session, target) ?? []
                const pkCols = pks.filter(pk => res.columns!.some(([n]) => n === pk))
                if (pkCols.length) res.editable = { schema: target.schema, table: target.table, primaryKeys: pkCols }
              }
            }
          } catch { /* 元数据不可用时降级为只读结果 */ }
        }
        const cancelled = controller.signal.aborted && !res.error
        if (cancelled) {
          res.error = { message: t('err.queryCancelled') }
        }
        results.push(res)
        statuses.push({
          index: idx,
          startLine: stmt.startLine,
          endLine: stmt.endLine,
          text: stmt.text,
          status: res.error ? 'error' : 'ok',
          error: res.error,
        })
        const isDdl = /^\s*(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(stmt.text)
        if (isDdl && !res.error) await this.cache.invalidateDs(config.id)
        const stmtRisk = risks[idx]
        const stmtConfirmed = stmtRisk.level === 'high'
        this.audit.append({
          connectionId: config.id,
          connectionName: config.name,
          groupEnv: group.env,
          sql: stmt.text,
          statementHash: createHash('sha256').update(stmt.text).digest('hex'),
          risk: stmtRisk.level,
          outcome: cancelled ? 'cancelled' : res.error ? 'error' : 'ok',
          confirmed: stmtConfirmed ? true : undefined,
          confirmTokenDigest: stmtConfirmed ? tokenDigest : undefined,
          durationMs: res.durationMs,
          detail: res.error?.message ?? (isDdl ? t('msg.ddlInvalidate') : undefined),
        })
        if (res.error && stopOnError) aborted = true
      }
      return { results, risks, statements: statuses, blocked: false, txActive: session.inTransaction }
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      this.activeRuns.delete(req.consoleId)
    }
  }

  async readTableData(consoleId: string, connectionId: string, target: TableRef, opts: Partial<TableDataOptions> = {}): Promise<ExecutionResult> {
    const config = this.datasources.requireConnection(connectionId)
    const driver = this.registry.require(config.type)
    if (!driver.capabilities.tableData || !driver.readTableData) {
      throw new Error(t('err.driverNoTableData', { driver: localize(driver.label) }))
    }
    const session = await this.openConsoleSession(consoleId, connectionId)
    const limit = Math.max(1, Math.min(opts.limit ?? this.config.defaultPageSize, this.config.maxRowsPerPage))
    return driver.readTableData(session, target, {
      ...opts,
      limit,
      offset: opts.offset !== undefined ? Math.min(opts.offset, this.config.maxOffset) : undefined,
    })
  }

  /** 结果表格行级新增 / 修改 / 删除：列白名单 + 主键定位 + 参数化写入 */
  async rowMutate(req: RowMutationRequest): Promise<ExecutionResult> {
    const config = this.datasources.requireConnection(req.connectionId)
    const group = this.datasources.groupOf(config)
    if (group.readOnly) throw new Error(t('err.readOnlyGroup', { name: localize(group.name) }))
    const driver = this.registry.require(config.type)
    const session = await this.openConsoleSession(req.consoleId, req.connectionId)
    if (!session.execParams) throw new Error(t('err.driverNoGridEdit', { driver: localize(driver.label) }))
    let target: { schema: string; table: string } = { schema: req.schema, table: req.table }
    if (session.canonicalTableRef) {
      const canon = await session.canonicalTableRef(target).catch(() => target)
      if (canon.schema) target = { schema: canon.schema, table: canon.table }
    }
    const cols = await driver.getMetadata(session, [target.schema, target.table])
    const allowedColumns = cols.filter(n => n.kind === 'column').map(n => n.name)
    const primaryKeys = await driver.getPrimaryKeyColumns?.(session, target) ?? []
    const { sql, params } = buildRowMutation({
      action: req.action,
      dialect: driver.resolveDialect?.(config) ?? driver.dialect,
      schema: target.schema,
      table: target.table,
      allowedColumns,
      primaryKeys,
      values: req.values,
      keyValues: req.keyValues,
    })
    const res = await session.execParams(sql, params, {
      maxRows: 1,
      timeoutMs: this.config.timeoutMs,
      autoCommit: session.autoCommit,
    })
    this.audit.append({
      connectionId: config.id,
      connectionName: config.name,
      groupEnv: group.env,
      sql,
      statementHash: createHash('sha256').update(sql).digest('hex'),
      risk: 'medium',
      outcome: res.error ? 'error' : 'ok',
      durationMs: res.durationMs,
      detail: res.error?.message ?? t('msg.rowMutation', { action: t(`action.${req.action}`), params: params.length }),
    })
    return res
  }

  /** 查看表/视图 DDL（或 Redis 键结构），复用共享元数据会话 */
  async tableDdl(connectionId: string, target: TableRef): Promise<TableDdlResult> {
    const config = this.datasources.requireConnection(connectionId)
    const driver = this.registry.require(config.type)
    if (!driver.capabilities.ddl || !driver.getTableDdl) {
      throw new Error(t('err.driverNoDdl', { driver: localize(driver.label) }))
    }
    const session = await this.ensureSharedSession(connectionId, config.id)
    return driver.getTableDdl(session, target)
  }

  async begin(consoleId: string): Promise<void> {
    await this.getSession(consoleId).begin()
  }
  async commit(consoleId: string): Promise<void> {
    await this.getSession(consoleId).commit()
  }
  async rollback(consoleId: string): Promise<void> {
    await this.getSession(consoleId).rollback()
  }

  /** 元数据读取复用同一连接上的共享会话，避免为每个树节点建立物理连接 */
  private async ensureSharedSession(connectionId: string, key: string): Promise<DriverSession> {
    const sessionKey = `__meta__:${key}`
    const existing = this.sessions.get(sessionKey)
    if (existing && !existing.isBroken?.()) {
      if (!existing.verifyAlive || await existing.verifyAlive().catch(() => false)) return existing
    }
    if (existing) await this.closeConsoleSession(sessionKey)
    const config = this.datasources.requireConnection(connectionId)
    const driver = this.registry.require(config.type)
    const session = await driver.openSession(config, this.requireSecret(config), this.driverContext())
    this.sessions.set(sessionKey, session)
    return session
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.closeConsoleSession(id)
  }
}
