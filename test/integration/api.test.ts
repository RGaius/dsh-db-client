import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  ConfigFieldSchema,
  ConnectionTestResult,
  DataSourceConfig,
  ExecutionResult,
  MetadataNode,
  Statement,
  TableDataOptions,
  TableDdlResult,
  TableRef,
  RunOptions,
} from '../../src/shared/types.ts'
import type { DataSourceDriver, DriverSession } from '../../src/host/drivers/types.ts'
import { createApiHandler } from '../../src/host/api/routes.ts'
import { createDbClient, type DbClientServices } from '../../src/host/services/db-client.ts'
import { DriverRegistry } from '../../src/host/drivers/registry.ts'
import { DataSourceService } from '../../src/host/services/datasource.ts'

class FakeSession implements DriverSession {
  inTransaction = false
  broken = false
  lastParams: unknown[] = []
  isBroken() { return this.broken }
  brokenReason() { return this.broken ? 'terminating connection due to idle-session timeout' : undefined }
  constructor(readonly id: string, readonly connectionId: string, readonly type: string, readonly autoCommit: boolean) {}
  async exec(stmt: Statement, opts: RunOptions): Promise<ExecutionResult> {
    if (/^SELECT/i.test(stmt.text)) {
      const rows = Array.from({ length: 3 }, (_, i) => [String(i + 1), `row-${i + 1}`])
      return { columns: [['id', 'int'], ['name', 'varchar']], rows: rows.slice(0, opts.maxRows), durationMs: 3 }
    }
    if (/^DROP/i.test(stmt.text)) return { affectedRows: 0, ddl: true, durationMs: 2 }
    if (/^FAIL/i.test(stmt.text)) return { error: { message: '模拟语句执行失败' }, durationMs: 1 }
    return { affectedRows: 1, durationMs: 1 }
  }
  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (!scope.length) return [{ name: 'order_db', kind: 'database' }]
    if (scope.length === 1) return [{ name: 'orders', kind: 'table' }]
    return [
      { name: 'id', kind: 'column', type: 'bigint' },
      { name: 'name', kind: 'column', type: 'varchar' },
    ]
  }
  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    return {
      ddl: `CREATE TABLE \`${target.schema ?? ''}\`.\`${target.table}\` (\n  \`id\` bigint NOT NULL\n);`,
      kind: target.kind === 'view' ? 'view' : target.kind === 'key' ? 'key' : 'table',
      dialect: 'MySQL',
      durationMs: 3,
    }
  }
  async readTableData(_target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    const total = 1200
    let rows = Array.from({ length: total }, (_, i) => [String(i + 1), `row-${i + 1}`])
    if (opts.search) rows = rows.filter(r => r[1].includes(opts.search!))
    const start = opts.cursor !== undefined ? Number(opts.cursor) : (opts.offset ?? 0)
    const limit = Math.min(opts.limit, 500)
    const page = rows.slice(start, start + limit + 1)
    const hasMore = page.length > limit
    const data = hasMore ? page.slice(0, limit) : page
    return {
      columns: [['id', 'bigint'], ['name', 'varchar']],
      rows: data,
      hasMore,
      nextCursor: opts.offset !== undefined ? undefined : data.length ? String(start + data.length) : undefined,
      totalRows: opts.count ? rows.length : undefined,
      truncated: opts.limit > 500,
      durationMs: 4,
    }
  }
  async execParams(sql: string, params: unknown[], options: RunOptions): Promise<ExecutionResult> {
    this.lastParams = params
    if (/^INSERT|^UPDATE|^DELETE/i.test(sql) && options.autoCommit === false) {
      return { error: { message: '意外的手动事务状态' }, durationMs: 1 }
    }
    return { affectedRows: 1, durationMs: 2 }
  }
  async getPrimaryKeyColumns(): Promise<string[]> { return ['id'] }
  async begin() { this.inTransaction = true }
  async commit() { this.inTransaction = false }
  async rollback() { this.inTransaction = false }
  async close() {}
}

class FakeDriver implements DataSourceDriver {
  lastSecret: string | undefined
  lastDatabase: string | undefined
  lastSession: FakeSession | undefined
  readonly type: string = 'mysql'
  readonly label: string = 'MySQL'
  readonly category = '关系型'
  readonly badge: string = 'SQL'
  readonly badgeClass: string = 'mysql'
  readonly description: string = 'Fake driver for tests'
  readonly dialect: string = 'MySQL'
  readonly defaultPort: number = 3306
  readonly capabilities = { sql: true, transaction: true, schemaLevel: false, cancel: true, tableData: true, ddl: true }
  readonly fields: ConfigFieldSchema[] = [
    { key: 'name', label: '连接名称', type: 'text', section: '基础', required: true },
    { key: 'host', label: '主机', type: 'text', section: '基础', required: true },
    { key: 'port', label: '端口', type: 'number', section: '基础', default: 3306 },
    { key: 'sshTunnel', label: 'SSH 隧道', type: 'checkbox', section: '高级', advanced: true },
    { key: 'sshHost', label: '跳板机', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  ]
  async testConnection(config: DataSourceConfig, secret?: string): Promise<ConnectionTestResult> {
    this.lastSecret = secret
    this.lastDatabase = config.database
    return { ok: true, version: '8.0.0', latencyMs: 5 }
  }
  async openSession(config: DataSourceConfig): Promise<DriverSession> {
    this.lastSession = new FakeSession(`s-${Date.now()}-${Math.random()}`, config.id, this.type, true)
    return this.lastSession
  }
  async getMetadata(session: DriverSession, scope?: string[]): Promise<MetadataNode[]> {
    return session.getMetadata(scope)
  }
  async readTableData(session: DriverSession, target: TableRef, opts: TableDataOptions): Promise<ExecutionResult> {
    return session.readTableData!(target, opts)
  }
  async getTableDdl(session: DriverSession, target: TableRef): Promise<TableDdlResult> {
    return session.getTableDdl!(target)
  }
  async getPrimaryKeyColumns(session: DriverSession, target: TableRef): Promise<string[]> {
    return session.getPrimaryKeyColumns ? session.getPrimaryKeyColumns(target) : []
  }
}

class FakeDamengDriver extends FakeDriver {
  override readonly type: string = 'dameng'
  override readonly label: string = '达梦 DM8'
  override readonly badge: string = 'DM'
  override readonly badgeClass: string = 'dameng'
  override readonly description: string = 'Fake dameng driver for tests'
  override readonly dialect: string = 'Dameng'
  override readonly defaultPort: number = 5236
}

const BASE = '/api/dsh-db-client'
let server: Server
let services: DbClientServices
let fakeDriver: FakeDriver
let baseUrl: string
let storageDir: string

beforeAll(async () => {
  storageDir = mkdtempSync(join(tmpdir(), 'dbc-api-'))
  const registry = new DriverRegistry()
  fakeDriver = new FakeDriver()
  registry.register(fakeDriver)
  registry.register(new FakeDamengDriver())
  services = createDbClient({ storageDir }, { registry })
  server = createServer(await createApiHandler(services))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  baseUrl = `http://127.0.0.1:${addr.port}${BASE}`
})

afterAll(async () => {
  await services.engine.closeAll()
  await new Promise<void>(resolve => server.close(() => resolve()))
  rmSync(storageDir, { recursive: true, force: true })
})

async function api(path: string, init?: RequestInit) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  return { status: res.status, body: await res.json() as any }
}

describe('HTTP API', () => {
  let connectionId: string

  it('health 与驱动 Schema 清单', async () => {
    const h = await api('/health')
    expect(h.status).toBe(200)
    expect(h.body.plugin).toBe('dsh-db-client')
    const d = await api('/drivers')
    expect(d.body[0].fields.find((f: any) => f.key === 'sshHost').whenField).toBe('sshTunnel')
  })

  it('设置：入口位置读写与非法值校验', async () => {
    const initial = await api('/settings')
    expect(initial.status).toBe(200)
    expect(initial.body).toEqual({ entryPosition: 'left' })

    const updated = await api('/settings', { method: 'PUT', body: JSON.stringify({ entryPosition: 'right' }) })
    expect(updated.status).toBe(200)
    expect(updated.body).toEqual({ entryPosition: 'right' })
    expect((await api('/settings')).body.entryPosition).toBe('right')

    const missing = await api('/settings', { method: 'PUT', body: JSON.stringify({}) })
    expect(missing.status).toBe(400)
    const invalid = await api('/settings', { method: 'PUT', body: JSON.stringify({ entryPosition: 'top' }) })
    expect(invalid.status).toBe(400)
    expect((await api('/settings')).body.entryPosition).toBe('right')

    const restored = await api('/settings', { method: 'PUT', body: JSON.stringify({ entryPosition: 'left' }) })
    expect(restored.body).toEqual({ entryPosition: 'left' })
  })

  it('分组与连接 CRUD、删除分组迁移', async () => {
    const groups = await api('/groups')
    const dev = groups.body.find((g: any) => g.env === 'dev')
    const created = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({ name: 'test-mysql', type: 'mysql', groupId: dev.id, host: '127.0.0.1', port: 3306, database: 'order_db' }),
    })
    expect(created.status).toBe(201)
    connectionId = created.body.id
    expect(created.body.passwordRef).toBeUndefined()

    const test = await api('/test-connection', { method: 'POST', body: JSON.stringify({ connectionId }) })
    expect(test.body.ok).toBe(true)
    expect(test.body.version).toBe('8.0.0')

    const moveGroup = await api('/groups', { method: 'POST', body: JSON.stringify({ name: '临时组', env: 'custom', color: '#fff' }) })
    await api(`/connections/${connectionId}`, { method: 'PATCH', body: JSON.stringify({ groupId: moveGroup.body.id }) })
    const del = await api(`/groups/${moveGroup.body.id}?target=${dev.id}`, { method: 'DELETE' })
    expect(del.body.moved).toBe(1)
    const conn = await api(`/connections/${connectionId}`)
    expect(conn.status).toBe(200)
    expect(conn.body.name).toBe('test-mysql')
    const list = await api('/connections')
    expect(list.body[0].groupId).toBe(dev.id)
  })

  it('元数据三级缓存与分级刷新', async () => {
    const first = await api(`/metadata/${connectionId}`)
    expect(first.body[0].name).toBe('order_db')
    const cached = await api(`/metadata/${connectionId}`)
    expect(cached.body).toEqual(first.body)
    const info = await api('/cache')
    expect(info.body.stats.hits).toBeGreaterThanOrEqual(1)

    const inv = await api('/metadata/invalidate', { method: 'POST', body: JSON.stringify({ connectionId, level: 'ds' }) })
    expect(inv.body.invalidated).toBeGreaterThanOrEqual(1)
    await api(`/metadata/${connectionId}?force=1`)
    expect((await api('/cache')).body.stats.forced).toBeGreaterThanOrEqual(1)
  })

  it('高危确认闸门：一次性令牌绑定 SQL/会话，且审计记录确认结果', async () => {
    const blocked = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c1', connectionId, sql: 'DROP TABLE orders' }),
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body.blocked).toBe(true)
    expect(blocked.body.needsConfirm).toBe(true)
    const token = blocked.body.confirmToken as string
    expect(token).toBeTruthy()

    // 篡改 SQL / 切换 console 后沿用令牌必须被拒绝
    const tampered = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c1', connectionId, sql: 'DROP TABLE users', confirmToken: token }),
    })
    expect(tampered.status).toBe(409)
    const otherConsole = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c2', connectionId, sql: 'DROP TABLE orders', confirmToken: token }),
    })
    expect(otherConsole.status).toBe(409)

    const ok = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c1', connectionId, sql: 'DROP TABLE orders', confirmToken: token }),
    })
    expect(ok.status).toBe(200)
    expect(ok.body.results[0].ddl).toBe(true)

    // 一次性：同一令牌不可重放
    const replay = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c1', connectionId, sql: 'DROP TABLE orders', confirmToken: token }),
    })
    expect(replay.status).toBe(409)

    const audit = await api(`/audit?connectionId=${connectionId}&outcome=ok`)
    expect(audit.body.total).toBeGreaterThanOrEqual(1)
    expect(audit.body.records[0].confirmed).toBe(true)
    expect(audit.body.records[0].statementHash).toMatch(/^[0-9a-f]{64}$/)
    expect(audit.body.records[0].confirmTokenDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('只读分组逐语句判定，堵住多语句与 CTE 绕过', async () => {
    const groups = await api('/groups')
    const ro = await api('/groups', { method: 'POST', body: JSON.stringify({ name: '只读测试组', env: 'prod', color: '#f07178' }) })
    await api(`/groups/${ro.body.id}`, { method: 'PATCH', body: JSON.stringify({ readOnly: true }) })
    const created = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({ name: 'ro-conn', type: 'mysql', groupId: ro.body.id, host: '127.0.0.1', port: 3306 }),
    })
    const cid = created.body.id
    const good = await api('/exec', { method: 'POST', body: JSON.stringify({ consoleId: 'c-ro', connectionId: cid, sql: 'SELECT 1; SHOW TABLES' }) })
    expect(good.status).toBe(200)
    expect(good.body.results).toHaveLength(2)

    for (const sql of [
      'SELECT 1; DROP TABLE orders',
      'WITH x AS (SELECT 1) DELETE FROM orders WHERE id IN (SELECT 1)',
      'SELECT * FROM orders INTO OUTFILE "/tmp/x"',
      'SELECT * FROM orders FOR UPDATE',
    ]) {
      const bad = await api('/exec', { method: 'POST', body: JSON.stringify({ consoleId: 'c-ro', connectionId: cid, sql }) })
      expect(bad.status, sql).toBe(409)
      expect(bad.body.blockedStatement).toBeGreaterThanOrEqual(1)
    }
    const mutate = await api('/row-mutate', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-ro', connectionId: cid, action: 'insert', schema: 'order_db', table: 'orders', values: { name: 'x' } }),
    })
    expect(mutate.status).toBe(400)
    await api(`/connections/${cid}`, { method: 'DELETE' })
    await api(`/groups/${ro.body.id}?target=${groups.body[0].id}`, { method: 'DELETE' })
  })

  it('手动事务模式与 /cancel 取消执行', async () => {
    const manual = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-manual', connectionId, sql: 'SELECT 1', autoCommit: false }),
    })
    expect(manual.status).toBe(200)
    expect(manual.body.txActive).toBe(true)
    expect(fakeDriver.lastSession?.inTransaction).toBe(true)
    await api('/tx', { method: 'POST', body: JSON.stringify({ consoleId: 'c-manual', action: 'rollback' }) })
    expect(fakeDriver.lastSession?.inTransaction).toBe(false)

    const cancel = await api('/cancel', { method: 'POST', body: JSON.stringify({ consoleId: 'c-no-run' }) })
    expect(cancel.body.cancelled).toBe(false)
  })

  it('多语句执行状态与默认遇错中断', async () => {
    const sql = 'SELECT 1;\nFAIL HERE;\nSELECT 2;\nSELECT 3'
    const stopped = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-stop', connectionId, sql }),
    })
    expect(stopped.status).toBe(200)
    expect(stopped.body.results).toHaveLength(2)
    expect(stopped.body.statements.map((s: { status: string }) => s.status))
      .toEqual(['ok', 'error', 'skipped', 'skipped'])
    expect(stopped.body.statements.map((s: { startLine: number }) => s.startLine)).toEqual([1, 2, 3, 4])
    expect(stopped.body.statements[1].error.message).toBe('模拟语句执行失败')

    const continued = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-stop', connectionId, sql, stopOnError: false }),
    })
    expect(continued.status).toBe(200)
    expect(continued.body.results).toHaveLength(4)
    expect(continued.body.statements.map((s: { status: string }) => s.status))
      .toEqual(['ok', 'error', 'ok', 'ok'])
  })

  it('结果表格编辑：单表 SELECT 标记可编辑，/row-mutate 参数化增删改', async () => {
    const exec = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-edit', connectionId, sql: 'SELECT id, name FROM orders' }),
    })
    expect(exec.body.results[0].editable).toEqual({ schema: 'order_db', table: 'orders', primaryKeys: ['id'] })
    const join = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-edit', connectionId, sql: 'SELECT a.id FROM orders a JOIN users b ON a.id = b.id' }),
    })
    expect(join.body.results[0].editable).toBeUndefined()

    const mutate = (body: Record<string, unknown>) => api('/row-mutate', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-edit', connectionId, schema: 'order_db', table: 'orders', ...body }),
    })
    const ins = await mutate({ action: 'insert', values: { name: 'new row' } })
    expect(ins.status).toBe(200)
    expect(ins.body.affectedRows).toBe(1)
    expect(fakeDriver.lastSession?.lastParams).toEqual(['new row'])

    const upd = await mutate({ action: 'update', values: { name: 'edited' }, keyValues: { id: 7 } })
    expect(upd.status).toBe(200)
    expect(fakeDriver.lastSession?.lastParams).toEqual(['edited', 7])

    const del = await mutate({ action: 'delete', keyValues: { id: 7 } })
    expect(del.status).toBe(200)
    expect(fakeDriver.lastSession?.lastParams).toEqual([7])

    const bad = await mutate({ action: 'update', values: { unknown_col: 'x' }, keyValues: { id: 7 } })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toContain('未知列')
  })

  it('表数据直览：默认 100 行、上限 500、游标翻页与跨列筛选', async () => {
    const p1 = await api(`/table-data?consoleId=c1&connectionId=${connectionId}&schema=order_db&table=orders`)
    expect(p1.body.rows).toHaveLength(100)
    expect(p1.body.hasMore).toBe(true)
    expect(p1.body.nextCursor).toBe('100')

    const p2 = await api(`/table-data?consoleId=c1&connectionId=${connectionId}&schema=order_db&table=orders&cursor=100`)
    expect(p2.body.rows[0][0]).toBe('101')

    const capped = await api(`/table-data?consoleId=c1&connectionId=${connectionId}&schema=order_db&table=orders&limit=500`)
    expect(capped.body.rows).toHaveLength(500)
    expect(capped.body.truncated).toBe(false)
    expect(capped.body.hasMore).toBe(true)

    const searched = await api(`/table-data?consoleId=c1&connectionId=${connectionId}&schema=order_db&table=orders&search=row-1199`)
    expect(searched.body.rows).toHaveLength(1)
    expect(searched.body.rows[0][1]).toBe('row-1199')

    const multi = await api(`/table-data?consoleId=c1&connectionId=${connectionId}&schema=order_db&table=orders&search=row-119`)
    expect(multi.body.rows).toHaveLength(11)

    const offset = await api(`/table-data?consoleId=c1&connectionId=${connectionId}&schema=order_db&table=orders&offset=250&limit=10&count=1`)
    expect(offset.body.rows[0][0]).toBe('251')
    expect(offset.body.totalRows).toBe(1200)
    expect(offset.body.nextCursor).toBeUndefined()
  })

  it('服务端流式 CSV 导出与审计清空', async () => {
    const res = await fetch(`${baseUrl}/table-data/export?consoleId=c-exp&connectionId=${connectionId}&schema=order_db&table=orders&limit=1200`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/csv')
    const csv = await res.text()
    const lines = csv.trim().split('\r\n')
    expect(lines[0]).toContain('id,name')
    expect(lines.length).toBeGreaterThan(1000)

    // limit 参数作为导出行数上限（不超过 maxExportRows）
    const capped = await fetch(`${baseUrl}/table-data/export?consoleId=c-exp-cap&connectionId=${connectionId}&schema=order_db&table=orders&limit=10`)
    expect(capped.status).toBe(200)
    const cappedLines = (await capped.text()).replace(/^\uFEFF/, '').trim().split('\r\n')
    expect(cappedLines.length).toBe(11)
    expect(cappedLines[0]).toBe('id,name')

    // 失败的导出返回 JSON 400 且不会进入 CSV 成功路径
    const failed = await fetch(`${baseUrl}/table-data/export?connectionId=nope&table=orders`)
    expect(failed.status).toBe(400)
    expect(failed.headers.get('content-type')).toContain('application/json')
    expect((await failed.json() as any).error).toBeTruthy()
    expect((await api('/health')).status).toBe(200)

    const cleared = await api('/audit', { method: 'DELETE' })
    expect(cleared.body.ok).toBe(true)
    expect(cleared.body.deleted).toBeGreaterThan(0)
    expect((await api('/audit')).body.total).toBe(0)
  })

  it('创建连接未传端口时使用驱动默认端口，而不是写死 3306', async () => {
    const created = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({ name: 'dm-default-port', type: 'dameng', host: '127.0.0.1' }),
    })
    expect(created.status).toBe(201)
    expect(created.body.port).toBe(5236)
    await api(`/connections/${created.body.id}`, { method: 'DELETE' })
    const unknown = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({ name: 'unknown-driver', type: 'not-a-driver', host: '127.0.0.1' }),
    })
    expect(unknown.status).toBe(400)
  })

  it('PATCH 显式清空 passwordRef 清理已存储密文', async () => {
    const created = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({ name: 'pw-clear', type: 'mysql', host: '127.0.0.1', password: 'to-be-cleared' }),
    })
    const id = created.body.id as string
    const ref = created.body.passwordRef as string
    expect(services.datasources.resolveRef(ref)).toBe('to-be-cleared')

    const cleared = await api(`/connections/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ passwordRef: '' }),
    })
    expect(cleared.status).toBe(200)
    expect(cleared.body.hasPassword).toBe(false)
    expect(cleared.body.passwordRef).toBeUndefined()
    expect(services.datasources.resolveRef(ref)).toBeUndefined()
    expect(readFileSync(join(storageDir, 'credentials.json'), 'utf8')).not.toContain('to-be-cleared')
    await api(`/connections/${id}`, { method: 'DELETE' })
  })

  it('SSL/SSH 表单字段落盘到 options，跳板机密码加密且不写明文', async () => {
    const created = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({
        name: 'ssh-conn', type: 'mysql', host: '10.1.1.1', port: 3306,
        ssl: true, tlsRejectUnauthorized: true, sshTunnel: true, sshHost: 'jump.example.com',
        sshUsername: 'ops', sshPassword: 'jump-secret',
      }),
    })
    expect(created.status).toBe(201)
    const c = created.body
    expect(c.options.ssl).toBe(true)
    expect(c.options.sshTunnel).toBe(true)
    expect(c.options.sshHost).toBe('jump.example.com')
    expect(c.options.sshPasswordRef).toMatch(/^env\(DSH_DB_.*_SSH_PASSWORD\)$/)
    expect(c.options.sshPassword).toBeUndefined()
    expect(readFileSync(join(storageDir, 'connections.json'), 'utf8')).not.toContain('jump-secret')
    expect(services.datasources.resolveRef(c.options.sshPasswordRef)).toBe('jump-secret')
    await api(`/connections/${c.id}`, { method: 'DELETE' })
    expect(services.datasources.resolveRef(c.options.sshPasswordRef)).toBeUndefined()
  })

  it('凭据链路：明文绑定内存引用、驱动收到 string、缺失时明确提示', async () => {
    const created = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({
        name: 'pg-auth', type: 'mysql', host: '127.0.0.1', port: 3306,
        username: 'synthetic_user', password: 'p@ss-w0rd',
      }),
    })
    expect(created.status).toBe(201)
    expect(created.body.passwordRef).toBe(`env(DSH_DB_${created.body.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_PASSWORD)`)
    expect(created.body.hasPassword).toBe(true)
    expect(created.body.credentialResolved).toBe(true)
    expect(readFileSync(join(storageDir, 'connections.json'), 'utf8')).not.toContain('p@ss-w0rd')

    const ok = await api('/test-connection', { method: 'POST', body: JSON.stringify({ connectionId: created.body.id }) })
    expect(ok.body.ok).toBe(true)
    expect(fakeDriver.lastSecret).toBe('p@ss-w0rd')

    // 加密凭据在重启后仍可解析
    const restarted = new DataSourceService(storageDir)
    expect(restarted.secretOf(restarted.requireConnection(created.body.id))).toBe('p@ss-w0rd')

    // 模拟凭据被清除（如主密钥丢失且无环境变量）
    services.datasources.setSecret(created.body.passwordRef, undefined)
    const missing = await api('/test-connection', { method: 'POST', body: JSON.stringify({ connectionId: created.body.id }) })
    expect(missing.body.ok).toBe(false)
    expect(missing.body.error).toContain('凭据未解析')
    expect(missing.body.error).toContain('DSH_DB_' + created.body.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_') + '_PASSWORD')
    await expect(services.engine.openConsoleSession('c-auth', created.body.id)).rejects.toThrow('凭据未解析')

    // 编辑连接重填密码
    const patched = await api(`/connections/${created.body.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ password: 'new-p@ss' }),
    })
    expect(patched.body.credentialResolved).toBe(true)
    expect(services.datasources.secretOf(services.datasources.requireConnection(created.body.id))).toBe('new-p@ss')

    await api(`/connections/${created.body.id}`, { method: 'DELETE' })
    expect(services.datasources.resolveRef(created.body.passwordRef)).toBeUndefined()
  })

  it('未保存表单测试连接：明文与 env(VAR) 均解析为 string，且不创建连接', async () => {
    const before = (await api('/connections')).body.length
    const plain = await api('/test-connection', {
      method: 'POST',
      body: JSON.stringify({ config: { type: 'mysql', host: '127.0.0.1', port: 3306 }, password: 'temp-secret' }),
    })
    expect(plain.body.ok).toBe(true)
    expect(fakeDriver.lastSecret).toBe('temp-secret')

    process.env.DSH_DB_INLINE_TEST = 'env-secret'
    const envRef = await api('/test-connection', {
      method: 'POST',
      body: JSON.stringify({ config: { type: 'mysql', host: '127.0.0.1', port: 3306 }, password: 'env(DSH_DB_INLINE_TEST)' }),
    })
    expect(envRef.body.ok).toBe(true)
    expect(fakeDriver.lastSecret).toBe('env-secret')
    delete process.env.DSH_DB_INLINE_TEST
    expect((await api('/connections')).body.length).toBe(before)
  })

  it('数据源连接状态：主动连接、断开与会话计数', async () => {
    await api(`/connections/${connectionId}/disconnect`, { method: 'POST' })
    const before = await api(`/connections/${connectionId}`)
    expect(before.body.connected).toBe(false)
    expect(before.body.sessionCount).toBe(0)

    const conn = await api(`/connections/${connectionId}/connect`, { method: 'POST' })
    expect(conn.body.ok).toBe(true)
    expect(conn.body.connected).toBe(true)
    const after = await api(`/connections/${connectionId}`)
    expect(after.body.connected).toBe(true)
    expect(after.body.sessionCount).toBeGreaterThanOrEqual(1)

    const list = await api('/connections')
    expect(list.body.find((c: any) => c.id === connectionId).connected).toBe(true)

    const disc = await api(`/connections/${connectionId}/disconnect`, { method: 'POST' })
    expect(disc.body.ok).toBe(true)
    expect(disc.body.closed).toBeGreaterThanOrEqual(1)
    const afterDisc = await api(`/connections/${connectionId}`)
    expect(afterDisc.body.connected).toBe(false)
    expect(afterDisc.body.sessionCount).toBe(0)
  })

  it('编辑连接修改库时继承已保存凭据，且身份变更后断开旧会话', async () => {
    const created = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({
        name: 'pg-edit-db', type: 'mysql', host: '10.0.0.1', port: 5432,
        database: 'db_old', username: 'u', password: 'remembered-secret',
      }),
    })
    const id = created.body.id
    // 建立活跃会话，模拟已连接状态
    await api(`/connections/${id}/connect`, { method: 'POST' })
    expect((await api(`/connections/${id}`)).body.connected).toBe(true)

    // 编辑态表单密码留空，仅修改 database 后点击测试连接
    const tested = await api('/test-connection', {
      method: 'POST',
      body: JSON.stringify({
        connectionId: id,
        config: { type: 'mysql', host: '10.0.0.1', port: 5432, database: 'db_new', username: 'u' },
        password: '',
      }),
    })
    expect(tested.body.ok).toBe(true)
    expect(fakeDriver.lastSecret).toBe('remembered-secret')
    expect(fakeDriver.lastDatabase).toBe('db_new')

    // 显式指定未设置的 env(VAR) 时明确报错，不静默回退旧密码
    const badEnv = await api('/test-connection', {
      method: 'POST',
      body: JSON.stringify({
        connectionId: id,
        config: { type: 'mysql', host: '10.0.0.1', port: 5432, database: 'db_new', username: 'u' },
        password: 'env(DSH_DB_UNSET_FOR_EDIT_TEST)',
      }),
    })
    expect(badEnv.body.ok).toBe(false)
    expect(badEnv.body.error).toContain('凭据未解析')

    // 保存修改后旧会话被断开，下次按需连接使用新库
    const patched = await api(`/connections/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ database: 'db_new' }),
    })
    expect(patched.body.database).toBe('db_new')
    expect(patched.body.credentialResolved).toBe(true)
    expect(patched.body.connected).toBe(false)
    expect(patched.body.sessionCount).toBe(0)

    await api(`/connections/${id}`, { method: 'DELETE' })
  })

  it('服务端空闲超时断开会话：状态变灰、明确报错且可自动重建', async () => {
    await api('/session/open', { method: 'POST', body: JSON.stringify({ consoleId: 'c-broken', connectionId }) })
    const consoleSession = fakeDriver.lastSession!
    await api(`/connections/${connectionId}/connect`, { method: 'POST' })
    const sharedSession = fakeDriver.lastSession!

    consoleSession.broken = true
    sharedSession.broken = true

    const state = await api(`/connections/${connectionId}`)
    expect(state.body.connected).toBe(false)
    expect(state.body.sessionCount).toBe(0)

    const tx = await api('/tx', { method: 'POST', body: JSON.stringify({ consoleId: 'c-broken', action: 'begin' }) })
    expect(tx.status).toBe(400)
    expect(tx.body.error).toContain('会话已断开')

    const reconnect = await api(`/connections/${connectionId}/connect`, { method: 'POST' })
    expect(reconnect.body.ok).toBe(true)
    expect(fakeDriver.lastSession).not.toBe(sharedSession)
    expect((await api(`/connections/${connectionId}`)).body.connected).toBe(true)
  })

  it('GET /table-ddl 返回适配驱动方言的 DDL', async () => {
    const res = await api(`/table-ddl?connectionId=${connectionId}&schema=order_db&table=orders&kind=table`)
    expect(res.status).toBe(200)
    expect(res.body.dialect).toBe('MySQL')
    expect(res.body.kind).toBe('table')
    expect(res.body.ddl).toContain('CREATE TABLE `order_db`.`orders`')
    expect(res.body.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('通过 X-DSH-Locale 切换 API 错误消息、驱动表单、分组名与风险理由', async () => {
    const enHeaders = { 'X-DSH-Locale': 'en-US' }
    const zhHeaders = { 'X-DSH-Locale': 'zh-CN' }

    const enDrivers = await api('/drivers', { headers: enHeaders })
    expect(enDrivers.body[0].category).toBe('Relational')
    expect(enDrivers.body[0].fields.find((f: any) => f.key === 'name').label).toBe('Connection name')
    expect(enDrivers.body[0].fields.find((f: any) => f.key === 'name').section).toBe('Basic')
    const zhDrivers = await api('/drivers', { headers: zhHeaders })
    expect(zhDrivers.body[0].category).toBe('关系型')
    expect(zhDrivers.body[0].fields.find((f: any) => f.key === 'name').label).toBe('连接名称')

    const enGroups = await api('/groups', { headers: enHeaders })
    expect(enGroups.body.map((g: any) => g.name)).toContain('Production')
    const zhGroups = await api('/groups', { headers: zhHeaders })
    expect(zhGroups.body.map((g: any) => g.name)).toContain('生产环境')

    const enExec = await api('/exec', {
      method: 'POST',
      headers: enHeaders,
      body: JSON.stringify({ consoleId: 'c-i18n', connectionId, sql: 'DROP TABLE orders;' }),
    })
    expect(enExec.status).toBe(409)
    expect(enExec.body.blockReason).toContain('High-risk operation requires confirmation')
    expect(enExec.body.risks[0].reason).toContain('irreversible')

    const zhExec = await api('/exec', {
      method: 'POST',
      headers: zhHeaders,
      body: JSON.stringify({ consoleId: 'c-i18n', connectionId, sql: 'DROP TABLE orders;' }),
    })
    expect(zhExec.body.blockReason).toContain('高危操作需二次确认')
    expect(zhExec.body.risks[0].reason).toContain('不可逆')

    const enTx = await api('/tx', {
      method: 'POST', headers: enHeaders,
      body: JSON.stringify({ consoleId: 'c-i18n', action: 'nope' }),
    })
    expect(enTx.body.error).toContain('Unknown transaction action')
    const enMutate = await api('/row-mutate', {
      method: 'POST', headers: enHeaders,
      body: JSON.stringify({ consoleId: 'c-i18n', connectionId, action: 'update', schema: 'order_db', table: 'orders', values: { unknown_col: 1 }, keyValues: { id: 1 } }),
    })
    expect(enMutate.body.error).toContain('Unknown column')
  })

  it('二次复核回归：EXPLAIN ANALYZE 绕过、审计精确标记、排序 CSV、SSH 口令加密与删除连接断开', async () => {
    // 1) EXPLAIN ANALYZE 在只读组被拒，在普通组触发高危确认
    const groups = await api('/groups')
    const ro = await api('/groups', { method: 'POST', body: JSON.stringify({ name: 'ro-explain', env: 'prod', color: '#f07178' }) })
    await api(`/groups/${ro.body.id}`, { method: 'PATCH', body: JSON.stringify({ readOnly: true }) })
    const roConn = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({ name: 'ro-explain-conn', type: 'mysql', groupId: ro.body.id, host: '127.0.0.1', port: 3306 }),
    })
    const blocked = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-explain', connectionId: roConn.body.id, sql: 'EXPLAIN ANALYZE DELETE FROM orders' }),
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body.blockedStatement).toBe(1)

    await api('/audit', { method: 'DELETE' })
    const needConfirm = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({ consoleId: 'c-explain-normal', connectionId, sql: 'SELECT 1; EXPLAIN ANALYZE DELETE FROM orders' }),
    })
    expect(needConfirm.status).toBe(409)
    expect(needConfirm.body.needsConfirm).toBe(true)
    expect(needConfirm.body.risks[1].level).toBe('high')

    const confirmed = await api('/exec', {
      method: 'POST',
      body: JSON.stringify({
        consoleId: 'c-explain-normal', connectionId,
        sql: 'SELECT 1; EXPLAIN ANALYZE DELETE FROM orders', confirmToken: needConfirm.body.confirmToken,
      }),
    })
    expect(confirmed.status).toBe(200)
    const audit = await api(`/audit?connectionId=${connectionId}&outcome=ok`)
    const bySql = audit.body.records.filter((r: any) => String(r.sql).includes('EXPLAIN ANALYZE') || r.sql === 'SELECT 1')
    expect(bySql.some((r: any) => r.sql === 'SELECT 1' && !r.confirmed)).toBe(true)
    expect(bySql.some((r: any) => r.sql.includes('EXPLAIN ANALYZE') && r.confirmed === true)).toBe(true)

    // 2) 带自定义排序的 CSV 导出不再只导第一页
    const csvRes = await fetch(`${baseUrl}/table-data/export?consoleId=c-csv-sort&connectionId=${connectionId}&schema=order_db&table=orders&orderBy=name:desc&limit=1200`)
    expect(csvRes.status).toBe(200)
    const csvLines = (await csvRes.text()).trim().split('\r\n')
    expect(csvLines.length).toBeGreaterThan(1000)

    // 3) sshPassphrase 加密落盘，且 GET 不回显明文
    const ssh = await api('/connections', {
      method: 'POST',
      body: JSON.stringify({
        name: 'ssh-passphrase-conn', type: 'mysql', host: '10.1.1.2', port: 3306,
        sshTunnel: true, sshHost: 'jump.example.com', sshPassphrase: 'key-passphrase',
      }),
    })
    expect(ssh.status).toBe(201)
    expect(ssh.body.options.sshPassphraseRef).toMatch(/^env\(DSH_DB_.*_SSH_PASSPHRASE\)$/)
    expect(ssh.body.options.sshPassphrase).toBeUndefined()
    expect(readFileSync(join(storageDir, 'connections.json'), 'utf8')).not.toContain('key-passphrase')
    expect(services.datasources.resolveRef(ssh.body.options.sshPassphraseRef)).toBe('key-passphrase')

    // 4) 删除数据源先关闭活跃物理会话
    await api('/session/open', { method: 'POST', body: JSON.stringify({ consoleId: 'c-del', connectionId: ssh.body.id }) })
    expect(services.engine.connectionState(ssh.body.id).sessionCount).toBeGreaterThan(0)
    await api(`/connections/${ssh.body.id}`, { method: 'DELETE' })
    expect(services.engine.connectionState(ssh.body.id).sessionCount).toBe(0)
    expect(services.datasources.resolveRef(ssh.body.options.sshPassphraseRef)).toBeUndefined()

    await api(`/connections/${roConn.body.id}`, { method: 'DELETE' })
    await api(`/groups/${ro.body.id}?target=${groups.body[0].id}`, { method: 'DELETE' })
  })
})
