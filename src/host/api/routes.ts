import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ConfigFieldSchema, DataSourceConfig, DataSourceGroup } from '../../shared/types.ts'
import type { DbClientServices } from '../services/db-client.ts'
import { envRefName } from '../services/datasource.ts'
import { localize, localeFromRequest, t, withLocale } from '../i18n.ts'
import { csvCell } from '../../shared/csv.ts'

const BASE = '/api/dsh-db-client'

type SerializableField = Omit<ConfigFieldSchema, 'when'> & { whenField?: string }

function serializeGroups(services: DbClientServices) {
  return services.datasources.listGroups().map(g => ({ ...g, name: localize(g.name) }))
}

function serializeDrivers(services: DbClientServices) {
  return services.registry.list().map(d => ({
    type: d.type,
    label: localize(d.label),
    category: localize(d.category),
    badge: d.badge,
    badgeClass: d.badgeClass,
    description: localize(d.description),
    dialect: d.dialect,
    defaultPort: d.defaultPort,
    ext: d.ext,
    capabilities: d.capabilities,
    fields: d.fields.map((f): SerializableField => {
      const { when, ...rest } = f
      // when 依赖单字段真值，序列化为字段名供前端条件渲染
      let whenField: string | undefined
      if (when) {
        const m = when.toString().match(/v\.([A-Za-z0-9_]+)/)
        whenField = m?.[1]
      }
      return {
        ...rest,
        label: localize(f.label),
        section: localize(f.section),
        note: f.note ? localize(f.note) : f.note,
        placeholder: f.placeholder ? localize(f.placeholder) : f.placeholder,
        whenField,
      }
    }),
  }))
}

function serializeConnection(c: DataSourceConfig, services: DbClientServices) {
  const { password: _ignored, ...safe } = c as DataSourceConfig & { password?: unknown }
  const state = services.engine.connectionState(c.id)
  const options = safe.options
    ? (() => {
        const { sshPassword: _pw, sshPassphrase: _pp, ...rest } = safe.options
        return rest
      })()
    : safe.options
  return {
    ...safe,
    options,
    hasPassword: Boolean(c.passwordRef),
    credentialResolved: services.datasources.credentialResolved(c),
    connected: state.connected,
    sessionCount: state.sessionCount,
  }
}

/** 凭据缺失时给出可操作的提示，避免底层驱动抛出 SASL 等含糊错误 */
function credentialHint(config: DataSourceConfig, services: DbClientServices): string | undefined {
  if (!config.passwordRef || services.datasources.credentialResolved(config)) return undefined
  const name = envRefName(config.passwordRef) ?? config.passwordRef
  return t('err.credentialUnresolved', { name })
}

/**
 * 将表单中的密码转换为凭据引用并加密持久化：
 * - 输入 `env(NAME)` 时直接引用用户自己的环境变量；
 * - 输入明文密码时生成稳定的 `env(DSH_DB_<CONNECTION_ID>_PASSWORD)`，
 *   明文经 AES-256-GCM 加密存入 credentials.json，建连时按需解密；
 * - 输入空串表示清除密码。
 */
function secretRefFor(
  services: DbClientServices,
  connectionId: string,
  plain: string,
  suffix: string,
): string | undefined {
  const customEnv = envRefName(plain)
  if (customEnv) return `env(${customEnv})`
  const key = connectionId.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
  const ref = `env(DSH_DB_${key}_${suffix})`
  services.datasources.setSecret(ref, plain)
  return ref
}

function applyPasswordInput(
  services: DbClientServices,
  connectionId: string,
  body: Record<string, unknown>,
): string | undefined {
  if (typeof body.passwordRef === 'string') {
    const ref = body.passwordRef.trim() || undefined
    if (ref && !envRefName(ref)) throw new Error(t('err.passwordRefFormat'))
    if (ref) services.datasources.setSecret(ref, undefined)
    return ref
  }
  if (typeof body.password !== 'string') return undefined
  const password = body.password
  if (!password) return undefined
  return secretRefFor(services, connectionId, password, 'PASSWORD')
}

/** Schema 驱动表单的非核心字段统一收敛到 DataSourceConfig.options（含 SSL/SSH）。 */
const CORE_KEYS = new Set([
  'id', 'name', 'type', 'groupId', 'host', 'port', 'database', 'username',
  'password', 'passwordRef', 'hasPassword', 'credentialResolved',
  'connected', 'sessionCount',
])

function extractOptions(body: Record<string, unknown>, base?: Record<string, unknown>): Record<string, unknown> {
  const opts: Record<string, unknown> = { ...(base ?? {}) }
  for (const [k, v] of Object.entries(body)) {
    if (!CORE_KEYS.has(k)) opts[k] = v
  }
  return opts
}

/** 跳板机密码与私钥口令不明文落盘，改存加密凭据引用。 */
function applySshSecret(
  services: DbClientServices,
  connectionId: string,
  opts: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...opts }
  for (const [plainKey, refKey, suffix] of [
    ['sshPassword', 'sshPasswordRef', 'SSH_PASSWORD'],
    ['sshPassphrase', 'sshPassphraseRef', 'SSH_PASSPHRASE'],
  ] as const) {
    const pw = next[plainKey]
    if (typeof pw === 'string') {
      delete next[plainKey]
      const trimmed = pw.trim()
      // 留空表示继承已保存的跳板机凭据，与数据库密码编辑行为一致
      if (trimmed) next[refKey] = secretRefFor(services, connectionId, trimmed, suffix)
    }
  }
  return next
}

/**
 * 表单测试连接的凭据解析：
 * - 显式填写明文 / env(VAR) 时只按输入解析，解析失败给出明确提示；
 * - 密码框留空且处于编辑态时，继承已保存连接的凭据（内存 / 加密凭据库 / 环境变量），
 *   这样仅修改 database/host 等参数时无需重复输入密码。
 */
function resolveFormSecret(
  services: DbClientServices,
  body: Record<string, unknown>,
  existing?: DataSourceConfig,
): { secret?: string; error?: string } {
  const pw = typeof body.password === 'string' ? body.password.trim() : ''
  const ref = typeof body.passwordRef === 'string' ? body.passwordRef.trim() : ''
  let secret: string | undefined
  let refForHint: string | undefined

  if (pw) {
    const customEnv = envRefName(pw)
    if (customEnv) {
      refForHint = `env(${customEnv})`
      secret = services.datasources.resolveRef(refForHint)
    } else {
      secret = pw
    }
  } else if (ref) {
    refForHint = ref
    secret = services.datasources.resolveRef(ref)
  } else if (existing) {
    refForHint = existing.passwordRef
    secret = services.datasources.secretOf(existing)
  }

  if (secret === undefined && refForHint) {
    const name = envRefName(refForHint) ?? refForHint
    return { error: t('err.credentialUnresolved', { name }) }
  }
  return { secret }
}

/** 连接身份字段变化时需要关闭旧会话并失效该数据源的元数据缓存 */
const IDENTITY_FIELDS = ['type', 'host', 'port', 'database', 'username', 'passwordRef', 'options'] as const

const MAX_BODY_BYTES = 2 * 1024 * 1024

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Buffer)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new Error(t('err.bodyTooLarge'))
    chunks.push(buf)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

function json(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Cursor may be a scalar (single PK / legacy) or an array (composite PK tuple). */
function parseCursor(raw: string | null): unknown {
  if (raw === null || raw === '') return undefined
  try { return JSON.parse(raw) } catch { return raw }
}

/** Batch-by-batch server-side CSV export: never materializes the whole table in memory. */
async function streamTableCsv(
  _req: IncomingMessage,
  res: ServerResponse,
  services: DbClientServices,
  params: URLSearchParams,
): Promise<void> {
  const connectionId = params.get('connectionId') ?? ''
  const target = { schema: params.get('schema') ?? undefined, table: params.get('table') ?? '' }
  const base = tableDataParams(params)
  const exportId = `__export__:${connectionId}:${Math.random().toString(36).slice(2, 6)}`
  // 请求的 limit 作为导出上限（不超过配置的 maxExportRows），便于调用方按需请求部分数据
  const requested = Number(params.get('limit'))
  const max = Number.isFinite(requested) && requested > 0
    ? Math.min(services.config.maxExportRows, Math.max(1, Math.floor(requested)))
    : services.config.maxExportRows
  const pageSize = Math.min(500, services.config.maxRowsPerPage)
  let cursor = base.cursor
  let offset = base.offset
  let written = 0
  let headerSent = false

  // 先读取第一页再发送响应头：连接/权限/表不存在等错误仍能以 JSON 400 返回，
  // 避免 writeHead(200) 后再触发 ERR_HTTP_HEADERS_SENT 打挂宿主进程。
  const first = await services.engine.readTableData(exportId, connectionId, target, {
    ...base,
    count: false,
    limit: Math.min(pageSize, Math.max(1, max)),
    cursor,
    offset,
  })
  if (first.error) {
    await services.engine.closeConsoleSession(exportId).catch(() => {})
    json(res, 400, { error: first.error.message })
    return
  }

  const downloadName = `${target.table}.csv`
  // ASCII 回退文件名兼容忽略 filename* 的 WebView / Safari
  const asciiName = downloadName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'export.csv'
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
  })
  res.write('\uFEFF')
  let pending: typeof first | undefined = first
  try {
    while (written < max) {
      const out = pending ?? await services.engine.readTableData(exportId, connectionId, target, {
        ...base,
        count: false,
        limit: Math.min(pageSize, max - written),
        cursor,
        offset,
      })
      pending = undefined
      if (out.error) {
        res.write(`\n# ERROR: ${out.error.message}\n`)
        break
      }
      if (!headerSent) {
        res.write((out.columns ?? []).map(([n]) => csvCell(n)).join(',') + '\r\n')
        headerSent = true
      }
      const rows = out.rows ?? []
      for (const row of rows) res.write(row.map(csvCell).join(',') + '\r\n')
      written += rows.length
      if (!out.hasMore || !rows.length) break
      if (out.nextCursor !== undefined && out.nextCursor !== null) cursor = out.nextCursor
      else if (offset !== undefined) offset += rows.length
      // Custom sort / keyless tables have no cursor: fall back to LIMIT/OFFSET batches.
      else offset = rows.length
    }
  } catch (err) {
    // 响应头已发送，不能再走外层 JSON 错误响应，只把错误写入 CSV 尾部并结束
    if (!res.writableEnded) res.write(`\n# ERROR: ${(err as Error).message}\n`)
  } finally {
    if (!res.writableEnded) res.end()
    await services.engine.closeConsoleSession(exportId).catch(() => {})
  }
}

function tableDataParams(params: URLSearchParams) {
  return {
    limit: params.has('limit') ? Number(params.get('limit')) : undefined,
    cursor: parseCursor(params.get('cursor')),
    offset: params.has('offset') ? Number(params.get('offset')) : undefined,
    count: params.get('count') === '1',
    search: params.get('search') ?? params.get('filter') ?? undefined,
    orderBy: params.get('orderBy')?.split(',').filter(Boolean).map(pair => {
      const [column, dir] = pair.split(':')
      return { column, dir: dir === 'desc' ? 'desc' as const : 'asc' as const }
    }),
  }
}

export function createApiHandler(services: DbClientServices) {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const method = req.method ?? 'GET'
    try {
      if (!path.startsWith(BASE)) { json(res, 404, { error: 'Not found' }); return }
      const sub = path.slice(BASE.length) || '/'

      if (sub === '/health' && method === 'GET') {
        json(res, 200, { ok: true, plugin: 'dsh-db-client', drivers: services.registry.list().length })
        return
      }
      if (sub === '/config' && method === 'GET') {
        json(res, 200, {
          defaultPageSize: services.config.defaultPageSize,
          maxRowsPerPage: services.config.maxRowsPerPage,
          maxOffset: services.config.maxOffset,
          maxExportRows: services.config.maxExportRows,
          countThreshold: services.config.countThreshold,
          metadataCacheTtlMs: services.config.metadataCacheTtlMs,
          capabilities: services.registry.list().map(d => ({ type: d.type, capabilities: d.capabilities })),
        })
        return
      }
      if (sub === '/settings' && method === 'GET') {
        json(res, 200, services.uiSettings.get())
        return
      }
      if (sub === '/settings' && method === 'PUT') {
        const b = await readBody(req)
        if (b.entryPosition === undefined) {
          json(res, 400, { error: t('err.invalidEntryPosition') })
          return
        }
        json(res, 200, services.uiSettings.update({ entryPosition: b.entryPosition as 'left' | 'right' }))
        return
      }
      if (sub === '/drivers' && method === 'GET') {
        json(res, 200, serializeDrivers(services))
        return
      }

      if (sub === '/groups' && method === 'GET') {
        json(res, 200, serializeGroups(services))
        return
      }
      if (sub === '/groups' && method === 'POST') {
        const b = await readBody(req)
        const group = services.datasources.createGroup({
          name: String(b.name ?? ''),
          env: (b.env as DataSourceGroup['env']) ?? 'custom',
          color: String(b.color ?? '#c792ea'),
        })
        json(res, 201, { ...group, name: localize(group.name) })
        return
      }
      if (sub === '/groups/reorder' && method === 'POST') {
        const b = await readBody(req)
        const groups = services.datasources.reorderGroups((b.ids as string[]) ?? [])
        json(res, 200, groups.map(g => ({ ...g, name: localize(g.name) })))
        return
      }
      const groupMatch = sub.match(/^\/groups\/([^/]+)$/)
      if (groupMatch) {
        const id = decodeURIComponent(groupMatch[1])
        if (method === 'PATCH') {
          const group = services.datasources.updateGroup(id, await readBody(req) as Partial<DataSourceGroup>)
          json(res, 200, { ...group, name: localize(group.name) })
          return
        }
        if (method === 'DELETE') {
          json(res, 200, services.datasources.deleteGroup(id, url.searchParams.get('target') ?? undefined))
          return
        }
      }

      if (sub === '/connections' && method === 'GET') {
        json(res, 200, services.datasources.listConnections().map(c => serializeConnection(c, services)))
        return
      }
      if (sub === '/connections' && method === 'POST') {
        const b = await readBody(req)
        const id = `ds-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        const type = String(b.type ?? 'mysql')
        // 未知类型通过 registry 校验；未显式传端口时使用驱动默认端口（而非写死 3306）
        const driver = services.registry.require(type)
        const config = services.datasources.createConnection({
          id,
          name: String(b.name ?? ''),
          type: driver.type,
          groupId: String(b.groupId ?? 'ungrouped'),
          host: String(b.host ?? '127.0.0.1'),
          port: Number(b.port ?? driver.defaultPort),
          database: b.database ? String(b.database) : undefined,
          username: b.username ? String(b.username) : undefined,
          options: applySshSecret(services, id, extractOptions(b, b.options as Record<string, unknown> | undefined)),
        })
        const passwordRef = applyPasswordInput(services, config.id, b)
        if (passwordRef) services.datasources.updateConnection(config.id, { passwordRef })
        json(res, 201, serializeConnection(services.datasources.requireConnection(config.id), services))
        return
      }
      const connActionMatch = sub.match(/^\/connections\/([^/]+)\/(connect|disconnect)$/)
      if (connActionMatch && method === 'POST') {
        const id = decodeURIComponent(connActionMatch[1])
        const out = connActionMatch[2] === 'connect'
          ? await services.engine.connect(id)
          : await services.engine.disconnect(id)
        json(res, 200, out)
        return
      }
      const connMatch = sub.match(/^\/connections\/([^/]+)$/)
      if (connMatch) {
        const id = decodeURIComponent(connMatch[1])
        if (method === 'GET') {
          json(res, 200, serializeConnection(services.datasources.requireConnection(id), services))
          return
        }
        if (method === 'PATCH') {
          const b = await readBody(req)
          const { password: _password, passwordRef: _passwordRef, id: _id, hasPassword: _hp, credentialResolved: _cr, ...rest } = b
          const patch = { ...rest }
          delete patch.options
          if (b.password !== undefined || b.passwordRef !== undefined) {
            patch.passwordRef = applyPasswordInput(services, id, b)
          }
          const before = services.datasources.requireConnection(id)
          if (Object.keys(rest).some(k => !CORE_KEYS.has(k) || k === 'sshPassword' || k === 'sshPassphrase')) {
            patch.options = applySshSecret(services, id, extractOptions(b, before.options))
          }
          const identityChanged = IDENTITY_FIELDS.some(k => k in patch && JSON.stringify(before[k]) !== JSON.stringify(patch[k]))
          const updated = services.datasources.updateConnection(id, patch)
          // 修改数据库/主机/凭据等连接身份后，旧会话仍指向旧库，需断开以触发按需重连
          if (identityChanged) await services.engine.disconnect(id)
          json(res, 200, serializeConnection(updated, services))
          return
        }
        if (method === 'DELETE') {
          await services.engine.disconnect(id)
          services.datasources.deleteConnection(id)
          json(res, 200, { ok: true })
          return
        }
      }

      if (sub === '/test-connection' && method === 'POST') {
        const b = await readBody(req)
        // 右键菜单「测试连接」：仅传 connectionId，测试已保存配置
        if (b.connectionId && !b.config) {
          const connectionId = String(b.connectionId)
          const config = services.datasources.requireConnection(connectionId)
          const hint = credentialHint(config, services)
          const out = hint ? { ok: false, latencyMs: 0, error: hint } : await services.engine.testConnection(connectionId)
          json(res, 200, out)
          return
        }
        // 表单直连测试：不创建临时连接，也不持久化密码；编辑态可继承已保存连接的凭据
        const cfg = (b.config ?? {}) as Record<string, unknown>
        const existing = b.connectionId
          ? services.datasources.getConnection(String(b.connectionId))
          : undefined
        const driver = services.registry.require(String(cfg.type ?? 'mysql'))
        const opts = extractOptions(cfg, cfg.options as Record<string, unknown> | undefined)
        const sshPw = typeof opts.sshPassword === 'string' ? opts.sshPassword.trim() : ''
        delete opts.sshPassword
        if (sshPw) {
          const customEnv = envRefName(sshPw)
          if (customEnv) opts.sshPasswordRef = `env(${customEnv})`
          else opts.sshPassword = sshPw
        } else if (existing?.options?.sshPasswordRef && !opts.sshPasswordRef) {
          opts.sshPasswordRef = existing.options.sshPasswordRef
        }
        const sshPass = typeof opts.sshPassphrase === 'string' ? opts.sshPassphrase.trim() : ''
        delete opts.sshPassphrase
        if (sshPass) {
          const customEnv = envRefName(sshPass)
          if (customEnv) opts.sshPassphraseRef = `env(${customEnv})`
          else opts.sshPassphrase = sshPass
        } else if (existing?.options?.sshPassphraseRef && !opts.sshPassphraseRef) {
          opts.sshPassphraseRef = existing.options.sshPassphraseRef
        }
        const config: DataSourceConfig = {
          id: existing?.id ?? '__test__',
          name: String(cfg.name ?? ''),
          type: driver.type,
          groupId: String(cfg.groupId ?? 'ungrouped'),
          host: String(cfg.host ?? '127.0.0.1'),
          port: Number(cfg.port ?? driver.defaultPort),
          database: cfg.database ? String(cfg.database) : undefined,
          username: cfg.username ? String(cfg.username) : undefined,
          options: opts,
        }
        const { secret, error } = resolveFormSecret(services, b, existing)
        if (error) { json(res, 200, { ok: false, latencyMs: 0, error }); return }
        json(res, 200, await driver.testConnection(config, secret, { resolveRef: ref => services.datasources.resolveRef(ref) }))
        return
      }
      if (sub === '/session/open' && method === 'POST') {
        const b = await readBody(req)
        await services.engine.openConsoleSession(String(b.consoleId), String(b.connectionId))
        json(res, 200, { ok: true })
        return
      }
      if (sub === '/session/close' && method === 'POST') {
        const b = await readBody(req)
        await services.engine.closeConsoleSession(String(b.consoleId))
        json(res, 200, { ok: true })
        return
      }
      if (sub === '/tx' && method === 'POST') {
        const b = await readBody(req)
        const action = String(b.action)
        const cid = String(b.consoleId)
        if (action === 'begin') await services.engine.begin(cid)
        else if (action === 'commit') await services.engine.commit(cid)
        else if (action === 'rollback') await services.engine.rollback(cid)
        else throw new Error(t('err.unknownTxAction', { action }))
        json(res, 200, { ok: true })
        return
      }
      if (sub === '/exec' && method === 'POST') {
        const b = await readBody(req)
        const out = await services.engine.exec({
          consoleId: String(b.consoleId ?? ''),
          connectionId: String(b.connectionId ?? ''),
          sql: String(b.sql ?? ''),
          autoCommit: b.autoCommit !== false,
          confirmToken: typeof b.confirmToken === 'string' ? b.confirmToken : undefined,
          stopOnError: b.stopOnError !== false,
        })
        json(res, out.blocked ? 409 : 200, out)
        return
      }
      if (sub === '/cancel' && method === 'POST') {
        const b = await readBody(req)
        json(res, 200, await services.engine.cancel(String(b.consoleId ?? '')))
        return
      }
      if (sub === '/audit' && method === 'GET') {
        const q = url.searchParams
        json(res, 200, services.audit.list({
          limit: q.has('limit') ? Number(q.get('limit')) : undefined,
          offset: q.has('offset') ? Number(q.get('offset')) : undefined,
          connectionId: q.get('connectionId') ?? undefined,
          risk: q.get('risk') ?? undefined,
          outcome: q.get('outcome') ?? undefined,
        }))
        return
      }
      if (sub === '/audit' && method === 'DELETE') {
        json(res, 200, { ok: true, deleted: services.audit.clear() })
        return
      }
      if (sub === '/metadata/invalidate' && method === 'POST') {
        const b = await readBody(req)
        const n = await services.engine.invalidateMetadata(
          String(b.connectionId ?? ''),
          (b.level as 'ds' | 'db' | 'table') ?? 'ds',
          b.db ? String(b.db) : undefined,
          b.table ? String(b.table) : undefined,
        )
        json(res, 200, { invalidated: n })
        return
      }
      const metaMatch = sub.match(/^\/metadata\/([^/]+)$/)
      if (metaMatch && method === 'GET') {
        const scope = url.searchParams.get('scope')
        const force = url.searchParams.get('force') === '1'
        const nodes = await services.engine.metadata(
          decodeURIComponent(metaMatch[1]),
          scope ? scope.split(',') : [],
          force,
        )
        json(res, 200, nodes)
        return
      }
      if (sub === '/cache' && method === 'GET') {
        json(res, 200, services.engine.cacheInfo())
        return
      }
      if (sub === '/cache/expire' && method === 'POST') {
        services.cache.expireAll()
        json(res, 200, services.engine.cacheInfo())
        return
      }
      if (sub === '/table-data' && method === 'GET') {
        const out = await services.engine.readTableData(
          url.searchParams.get('consoleId') ?? '',
          url.searchParams.get('connectionId') ?? '',
          {
            schema: url.searchParams.get('schema') ?? undefined,
            table: url.searchParams.get('table') ?? '',
          },
          tableDataParams(url.searchParams),
        )
        json(res, 200, out)
        return
      }
      if (sub === '/table-data/export' && method === 'GET') {
        await streamTableCsv(req, res, services, url.searchParams)
        return
      }
      if (sub === '/row-mutate' && method === 'POST') {
        const b = await readBody(req)
        const out = await services.engine.rowMutate({
          consoleId: String(b.consoleId ?? ''),
          connectionId: String(b.connectionId ?? ''),
          action: b.action as 'insert' | 'update' | 'delete',
          schema: String(b.schema ?? ''),
          table: String(b.table ?? ''),
          values: b.values && typeof b.values === 'object' ? b.values as Record<string, unknown> : undefined,
          keyValues: b.keyValues && typeof b.keyValues === 'object' ? b.keyValues as Record<string, unknown> : undefined,
        })
        json(res, out.error ? 400 : 200, out)
        return
      }
      if (sub === '/table-ddl' && method === 'GET') {
        const out = await services.engine.tableDdl(
          url.searchParams.get('connectionId') ?? '',
          {
            schema: url.searchParams.get('schema') ?? undefined,
            table: url.searchParams.get('table') ?? '',
            kind: (url.searchParams.get('kind') as 'table' | 'view' | 'key' | null) ?? undefined,
          },
        )
        json(res, 200, out)
        return
      }

      json(res, 404, { error: t('err.unknownRoute', { method, path }) })
    } catch (err) {
      // 响应头已发送时（如流式导出中途失败）不能再写 JSON，避免二次 writeHead 抛错
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      json(res, 400, { error: (err as Error).message })
    }
  }
  return (req: IncomingMessage, res: ServerResponse): Promise<void> =>
    withLocale(localeFromRequest(req), () => handle(req, res))
}
