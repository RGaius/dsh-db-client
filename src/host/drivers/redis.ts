import { Redis, type RedisOptions } from 'ioredis'
import type {
  ConfigFieldSchema,
  ConnectionTestResult,
  DataSourceConfig,
  ExecutionResult,
  MetadataNode,
  RunOptions,
  Statement,
  TableDdlResult,
  TableRef,
} from '../../shared/types.ts'
import type { DataSourceDriver, DriverContext, DriverSession } from './types.ts'
import { formatRedisKeyDdl, type RedisDdlSample } from './ddl.ts'
import { buildTlsOptions, resolveEndpoint } from './net-options.ts'
import { t } from '../i18n.ts'

const SAFE_CMD = /^[A-Za-z][A-Za-z0-9_.-]*$/

function tokenize(cmd: string): string[] {
  const out: string[] = []
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cmd)) !== null) {
    out.push((m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, '$1'))
  }
  return out
}

function formatValue(v: unknown): string {
  if (v === null || v === undefined) return '(nil)'
  if (typeof v === 'string') return v
  if (Buffer.isBuffer(v)) return v.toString('utf8')
  if (Array.isArray(v)) return JSON.stringify(v.map(formatValue))
  return String(v)
}

const FIELDS: ConfigFieldSchema[] = [
  { key: 'name', label: '连接名称', type: 'text', section: '基础', required: true },
  { key: 'host', label: '主机', type: 'text', section: '基础', default: '127.0.0.1', required: true },
  { key: 'port', label: '端口', type: 'number', section: '基础', default: 6379, required: true },
  { key: 'database', label: '逻辑库', type: 'text', section: '基础', default: '0' },
  { key: 'username', label: '用户名', type: 'text', section: '认证' },
  { key: 'password', label: '密码', type: 'password', section: '认证', note: '加密存储，建连时自动解密 · 可填 env(VAR)' },
  { key: 'tls', label: '启用 TLS', type: 'checkbox', section: '高级', advanced: true },
  { key: 'tlsRejectUnauthorized', label: '校验证书', type: 'checkbox', section: '高级', advanced: true, default: true, when: v => Boolean(v.tls) },
  { key: 'sslCaFile', label: 'CA 证书路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.tls) },
  { key: 'sshTunnel', label: '启用 SSH 隧道', type: 'checkbox', section: '高级', advanced: true },
  { key: 'sshHost', label: '跳板机地址', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPort', label: '跳板机端口', type: 'number', section: '高级', advanced: true, default: 22, when: v => Boolean(v.sshTunnel) },
  { key: 'sshUsername', label: '跳板机用户名', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPassword', label: '跳板机密码', type: 'password', section: '高级', advanced: true, note: '加密存储，可留空改用私钥', when: v => Boolean(v.sshTunnel) },
  { key: 'sshPrivateKeyPath', label: '跳板机私钥路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshHostKeyFingerprint', label: '跳板机主机密钥指纹 (可选)', type: 'text', section: '高级', advanced: true, placeholder: 'SHA256:...', when: v => Boolean(v.sshTunnel) },
  { key: 'keyPattern', label: '键空间扫描模式', type: 'text', section: '高级', advanced: true, default: '*' },
  { key: 'scanCount', label: 'SCAN 批量', type: 'number', section: '高级', advanced: true, default: 200 },
]

export class RedisSession implements DriverSession {
  inTransaction = false
  private brokenReasonText?: string
  constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly type: string,
    readonly autoCommit: boolean,
    private readonly client: Redis,
    private readonly endpoint?: { close(): Promise<void> },
  ) {
    this.client.on('error', err => { this.brokenReasonText = err.message })
  }

  isBroken(): boolean { return this.brokenReasonText !== undefined }
  brokenReason(): string | undefined { return this.brokenReasonText }

  async exec(statement: Statement, options: RunOptions): Promise<ExecutionResult> {
    const t0 = Date.now()
    const tokens = tokenize(statement.text)
    if (!tokens.length || !SAFE_CMD.test(tokens[0])) {
      return { durationMs: Date.now() - t0, error: { message: t('err.invalidRedisCommand') } }
    }
    try {
      if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
      const raw = await this.call(tokens)
      const cmd = tokens[0].toUpperCase()
      if (raw === null || raw === undefined) return { rowCount: 0, durationMs: Date.now() - t0 }
      if (typeof raw === 'number') return { affectedRows: raw, durationMs: Date.now() - t0 }
      if (typeof raw === 'string' && !['GET', 'HGET', 'LINDEX', 'SET', 'PING', 'INFO'].includes(cmd)) {
        return { affectedRows: 1, durationMs: Date.now() - t0 }
      }
      if (Array.isArray(raw)) {
        if (raw.length && Array.isArray(raw[0])) {
          const cols = ['key', 'value']
          const rows = raw.slice(0, options.maxRows).map(pair => [formatValue((pair as unknown[])[0]), formatValue((pair as unknown[])[1])])
          return { columns: cols.map(c => [c, 'string']), rows, truncated: raw.length > options.maxRows, durationMs: Date.now() - t0 }
        }
        const rows = raw.slice(0, options.maxRows).map((v, i) => [String(i), formatValue(v)])
        return { columns: [['index', 'int'], ['value', 'string']], rows, truncated: raw.length > options.maxRows, durationMs: Date.now() - t0 }
      }
      return { columns: [['value', 'string']], rows: [[formatValue(raw)]], durationMs: Date.now() - t0 }
    } catch (err) {
      return { durationMs: Date.now() - t0, error: { message: (err as Error).message } }
    }
  }

  async getTableDdl(target: TableRef): Promise<TableDdlResult> {
    const t0 = Date.now()
    if (this.brokenReasonText) throw new Error(t('err.sessionBroken', { reason: this.brokenReasonText }))
    const key = target.table
    const type = await this.client.type(key)
    if (type === 'none') {
      return {
        ddl: '', kind: 'key', dialect: 'Redis', durationMs: Date.now() - t0,
        error: { message: t('err.keyNotFound', { key }) },
      }
    }
    const ttl = await this.client.ttl(key)
    let encoding: string | undefined
    try {
      encoding = String(await this.send(['OBJECT', 'ENCODING', key]))
    } catch { /* 部分托管 Redis 禁用 OBJECT 命令 */ }
    const sample: RedisDdlSample[] = []
    let size: number | undefined
    switch (type) {
      case 'string': {
        const raw = await this.client.get(key)
        size = raw?.length ?? 0
        sample.push({ value: raw ?? '' })
        break
      }
      case 'hash': {
        size = await this.client.hlen(key)
        const [, pairs] = await this.client.hscan(key, '0', 'COUNT', 12)
        for (let i = 0; i + 1 < pairs.length; i += 2) sample.push({ label: pairs[i], value: pairs[i + 1] })
        break
      }
      case 'list': {
        size = await this.client.llen(key)
        sample.push(...(await this.client.lrange(key, 0, 11)).map(v => ({ value: v })))
        break
      }
      case 'set': {
        size = await this.client.scard(key)
        const [, members] = await this.client.sscan(key, '0', 'COUNT', 12)
        sample.push(...members.map(v => ({ value: v })))
        break
      }
      case 'zset': {
        size = await this.client.zcard(key)
        const [, pairs] = await this.client.zscan(key, '0', 'COUNT', 12)
        for (let i = 0; i + 1 < pairs.length; i += 2) sample.push({ score: pairs[i + 1], value: pairs[i] })
        break
      }
      case 'stream': {
        size = await this.send(['XLEN', key]).then(Number).catch(() => undefined)
        break
      }
    }
    const ddl = formatRedisKeyDdl({
      key, db: target.schema ?? 'db', type, ttl, encoding, size, sample,
    })
    return { ddl, kind: 'key', dialect: 'Redis', durationMs: Date.now() - t0 }
  }

  /**
   * ioredis 5 的 sendCommand 接收 Command 对象而非字符串数组（传数组会抛
   * `Cannot read properties of undefined (reading 'toLowerCase')`）；使用 call(cmd, ...args) 发送原始命令。
   */
  private call(args: string[]): Promise<unknown> {
    const [cmd, ...rest] = args
    return (this.client as unknown as { call: (cmd: string, ...args: string[]) => Promise<unknown> }).call(cmd, ...rest)
  }

  private send(args: string[]): Promise<unknown> {
    return this.call(args)
  }

  async getMetadata(scope: string[] = []): Promise<MetadataNode[]> {
    if (scope.length === 0) {
      const dbCount = 16
      return Array.from({ length: dbCount }, (_, i) => ({ name: `db${i}`, kind: 'db' as const }))
    }
    const keys = await this.client.scan(0, 'COUNT', 500)
    const [cursor, list] = keys
    let all = [...list]
    let c = cursor
    while (c !== '0' && all.length < 500) {
      const [next, batch] = await this.client.scan(c, 'COUNT', 200)
      all.push(...batch)
      c = next
    }
    const nodes: MetadataNode[] = []
    for (const key of all) {
      const [type, ttl] = await Promise.all([this.client.type(key), this.client.ttl(key)])
      nodes.push({ name: key, kind: 'key', type: `${type} · ${ttl < 0 ? t('ddl.redisPermanent') : `${ttl}s`}` })
    }
    return nodes.sort((a, b) => a.name.localeCompare(b.name))
  }

  async begin(): Promise<void> { throw new Error(t('err.redisNoTx')) }
  async commit(): Promise<void> { throw new Error(t('err.redisNoTx')) }
  async rollback(): Promise<void> { throw new Error(t('err.redisNoTx')) }
  async close(): Promise<void> {
    await this.client.quit().catch(() => this.client.disconnect())
    await this.endpoint?.close().catch(() => {})
  }
}

export class RedisDriver implements DataSourceDriver {
  readonly type = 'redis'
  readonly label = 'Redis'
  readonly category = '键值型'
  readonly badge = 'KV'
  readonly badgeClass = 'redis'
  readonly description = 'Redis 6+，SCAN 键空间浏览与 RESP 命令执行'
  readonly dialect = 'Redis'
  readonly defaultPort = 6379
  readonly capabilities = { sql: false, transaction: false, schemaLevel: false, cancel: false, tableData: false, ddl: true }
  readonly fields = FIELDS

  private options(config: DataSourceConfig, secret?: string, endpoint?: { host: string; port: number }): Record<string, unknown> {
    const opts = config.options ?? {}
    return {
      host: endpoint?.host ?? config.host,
      port: endpoint?.port ?? config.port,
      username: config.username || undefined,
      password: secret || undefined,
      db: Number(config.database ?? 0),
      tls: buildTlsOptions(opts, Boolean(opts.tls)),
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 10000,
    }
  }

  async testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult> {
    const t0 = Date.now()
    let endpoint: Awaited<ReturnType<typeof resolveEndpoint>> | undefined
    let client: Redis | undefined
    try {
      endpoint = await resolveEndpoint(config, context)
      client = new Redis(this.options(config, secret, endpoint) as RedisOptions)
      const pong = await client.ping()
      const info = await client.info('server')
      return { ok: pong === 'PONG', version: info.match(/redis_version:([\d.]+)/)?.[1], latencyMs: Date.now() - t0 }
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, error: (err as Error).message }
    } finally {
      client?.disconnect()
      await endpoint?.close().catch(() => {})
    }
  }

  async openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession> {
    const endpoint = await resolveEndpoint(config, context)
    try {
      const client = new Redis(this.options(config, secret, endpoint) as RedisOptions)
      await client.connect()
      return new RedisSession(`s-${Date.now().toString(36)}`, config.id, this.type, true, client, endpoint)
    } catch (err) {
      await endpoint.close().catch(() => {})
      throw err
    }
  }

  async getMetadata(session: DriverSession, scope?: string[]): Promise<MetadataNode[]> {
    return session.getMetadata(scope)
  }

  async getTableDdl(session: DriverSession, target: TableRef): Promise<TableDdlResult> {
    if (!session.getTableDdl) throw new Error(t('err.sessionNoKeyStructure'))
    return session.getTableDdl(target)
  }
}
