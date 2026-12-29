import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { DataSourceConfig, DataSourceGroup, GroupEnv } from '../../shared/types.ts'
import { t } from '../i18n.ts'

export type CredentialResolver = (ref: string) => string | undefined

export const UNGROUPED: DataSourceGroup = {
  id: 'ungrouped', name: '未分组', env: 'custom', color: '#707b8f', order: 999,
}

const DEFAULT_GROUPS: DataSourceGroup[] = [
  { id: 'g-prod', name: '生产环境', env: 'prod', color: '#f07178', order: 1 },
  { id: 'g-staging', name: '预发环境', env: 'staging', color: '#e8b45c', order: 2 },
  { id: 'g-dev', name: '开发环境', env: 'dev', color: '#56c2d6', order: 3 },
]

export const ENV_REF_RE = /^env\(([A-Za-z_][A-Za-z0-9_]*)\)$/

/** 解析 env(VAR_NAME) 引用中的变量名；非法引用返回 undefined */
export function envRefName(ref: string | undefined): string | undefined {
  const m = typeof ref === 'string' ? ref.trim().match(ENV_REF_RE) : null
  return m?.[1]
}

export function defaultCredentialResolver(ref: string): string | undefined {
  const name = envRefName(ref)
  const value = name ? process.env[name] : undefined
  return typeof value === 'string' ? value : undefined
}

const CIPHER_PREFIX = 'enc:v1:'
const MASTER_KEY_ENV = 'DSH_DB_CLIENT_MASTER_KEY'

/** 读取或生成本机主密钥（32 字节 hex，文件权限 0600）；支持外部环境变量覆盖 */
function loadMasterKey(storageDir: string): Buffer {
  const fromEnv = process.env[MASTER_KEY_ENV]
  if (fromEnv && /^[0-9a-fA-F]{64}$/.test(fromEnv.trim())) {
    return Buffer.from(fromEnv.trim(), 'hex')
  }
  const keyFile = join(storageDir, '.master-key')
  if (existsSync(keyFile)) {
    const saved = readFileSync(keyFile, 'utf8').trim()
    if (/^[0-9a-fA-F]{64}$/.test(saved)) return Buffer.from(saved, 'hex')
  }
  const key = randomBytes(32)
  writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 })
  return key
}

/** AES-256-GCM 加密，密文带随机 IV 与认证标签，格式 enc:v1:<iv>:<tag>:<cipher> */
function encryptSecret(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return CIPHER_PREFIX + [iv, cipher.getAuthTag(), data].map(b => b.toString('base64')).join(':')
}

/** 解密失败（密钥轮换、文件损坏等）返回 undefined，不抛异常 */
function decryptSecret(blob: string, key: Buffer): string | undefined {
  try {
    if (!blob.startsWith(CIPHER_PREFIX)) return undefined
    const [ivB64, tagB64, dataB64] = blob.slice(CIPHER_PREFIX.length).split(':')
    if (!ivB64 || !tagB64 || !dataB64) return undefined
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    return undefined
  }
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  try { return JSON.parse(readFileSync(path, 'utf8')) as T }
  catch { return fallback }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 })
}

/** 连接与分组存储：分组独立持久化，连接仅引用 groupId */
export class DataSourceService {
  private groups: DataSourceGroup[] = []
  private connections: DataSourceConfig[] = []
  /** 进程内明文缓存：仅加速重复读取，重启后由加密凭据库或环境变量恢复 */
  private readonly secrets = new Map<string, string>()
  private readonly groupsFile: string
  private readonly connectionsFile: string
  private readonly credentialsFile: string
  private readonly masterKey: Buffer
  /** 加密后的凭据密文（key 为 env 变量名），持久化在 credentials.json */
  private encryptedSecrets: Record<string, string> = {}

  constructor(
    storageDir: string,
    private readonly resolveCredential: CredentialResolver = defaultCredentialResolver,
  ) {
    mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    this.groupsFile = join(storageDir, 'groups.json')
    this.connectionsFile = join(storageDir, 'connections.json')
    this.credentialsFile = join(storageDir, 'credentials.json')
    this.masterKey = loadMasterKey(storageDir)
    this.encryptedSecrets = readJson<Record<string, string>>(this.credentialsFile, {})
    this.groups = readJson<DataSourceGroup[]>(this.groupsFile, DEFAULT_GROUPS)
    this.connections = readJson<DataSourceConfig[]>(this.connectionsFile, [])
    if (!this.groups.length) this.groups = [...DEFAULT_GROUPS]
    this.migrateLegacyPlaintextPasswords()
  }

  /** 兼容旧版本误写入 connections.json 的明文 password：转入内存凭据并立即从磁盘清除 */
  private migrateLegacyPlaintextPasswords(): void {
    let dirty = false
    for (const c of this.connections) {
      const legacy = (c as DataSourceConfig & { password?: unknown }).password
      if (typeof legacy !== 'string' || !legacy) continue
      const ref = envRefName(c.passwordRef)
        ? c.passwordRef!
        : `env(DSH_DB_${c.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_PASSWORD)`
      c.passwordRef = ref
      this.setSecret(ref, legacy)
      delete (c as DataSourceConfig & { password?: string }).password
      dirty = true
    }
    if (dirty) this.saveConnections()
  }

  listGroups(): DataSourceGroup[] {
    return [...this.groups].sort((a, b) => a.order - b.order)
  }

  groupOf(connection: DataSourceConfig): DataSourceGroup {
    return this.groups.find(g => g.id === connection.groupId) ?? UNGROUPED
  }

  createGroup(input: Pick<DataSourceGroup, 'name' | 'env' | 'color'>): DataSourceGroup {
    const order = this.groups.reduce((m, g) => Math.max(m, g.order), 0) + 1
    const group: DataSourceGroup = {
      id: `g-${Date.now().toString(36)}`,
      name: input.name.trim(),
      env: input.env ?? 'custom',
      color: input.color ?? '#c792ea',
      order,
    }
    this.groups.push(group)
    this.saveGroups()
    return group
  }

  updateGroup(id: string, patch: Partial<Pick<DataSourceGroup, 'name' | 'env' | 'color' | 'order' | 'readOnly'>>): DataSourceGroup {
    const group = this.requireGroup(id)
    Object.assign(group, patch)
    this.saveGroups()
    return group
  }

  reorderGroups(ids: string[]): DataSourceGroup[] {
    ids.forEach((id, idx) => {
      const g = this.groups.find(x => x.id === id)
      if (g) g.order = idx + 1
    })
    this.saveGroups()
    return this.listGroups()
  }

  /** 原子删除分组：先迁移连接，再移除分组定义 */
  deleteGroup(id: string, targetGroupId = UNGROUPED.id): { moved: number } {
    this.requireGroup(id)
    const target = this.groups.find(g => g.id === targetGroupId) ?? UNGROUPED
    if (target.id === id) throw new Error(t('err.groupMigrateSelf'))
    let moved = 0
    for (const c of this.connections) {
      if (c.groupId === id) { c.groupId = target.id; moved++ }
    }
    this.groups = this.groups.filter(g => g.id !== id)
    if (!this.groups.length) this.groups.push({ ...DEFAULT_GROUPS[2] })
    this.saveGroups()
    this.saveConnections()
    return { moved }
  }

  listConnections(): DataSourceConfig[] {
    return [...this.connections]
  }

  getConnection(id: string): DataSourceConfig | undefined {
    return this.connections.find(c => c.id === id)
  }

  requireConnection(id: string): DataSourceConfig {
    const c = this.getConnection(id)
    if (!c) throw new Error(t('err.connectionNotFound', { id }))
    return c
  }

  createConnection(input: Omit<DataSourceConfig, 'id'> & { id?: string }): DataSourceConfig {
    const { password: _ignored, ...safe } = input as typeof input & { password?: unknown }
    const config: DataSourceConfig = {
      ...safe,
      id: input.id || `ds-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      groupId: this.groups.some(g => g.id === input.groupId) ? input.groupId : UNGROUPED.id,
    }
    this.connections.push(config)
    this.saveConnections()
    return config
  }

  updateConnection(id: string, patch: Partial<Omit<DataSourceConfig, 'id'>>): DataSourceConfig {
    const c = this.requireConnection(id)
    const oldRef = c.passwordRef
    const { password: _ignored, ...safe } = patch as typeof patch & { password?: unknown }
    Object.assign(c, safe)
    // 显式清空密码（PATCH passwordRef: '' → undefined）同样需要删除旧密文；
    // 用 key 是否存在判断，避免 undefined 值被当作「未提交该字段」。
    if ('passwordRef' in patch && patch.passwordRef !== oldRef && oldRef) {
      this.setSecret(oldRef, undefined)
    }
    const oldSshRef = typeof c.options?.sshPasswordRef === 'string' ? c.options.sshPasswordRef : undefined
    const newSshRef = typeof patch.options?.sshPasswordRef === 'string' ? patch.options.sshPasswordRef : undefined
    if (patch.options !== undefined && newSshRef !== oldSshRef && oldSshRef) {
      this.setSecret(oldSshRef, undefined)
    }
    const oldPassRef = typeof c.options?.sshPassphraseRef === 'string' ? c.options.sshPassphraseRef : undefined
    const newPassRef = typeof patch.options?.sshPassphraseRef === 'string' ? patch.options.sshPassphraseRef : undefined
    if (patch.options !== undefined && newPassRef !== oldPassRef && oldPassRef) {
      this.setSecret(oldPassRef, undefined)
    }
    if (patch.groupId && !this.groups.some(g => g.id === patch.groupId)) c.groupId = UNGROUPED.id
    this.saveConnections()
    return c
  }

  moveConnection(id: string, groupId: string): DataSourceConfig {
    return this.updateConnection(id, { groupId })
  }

  deleteConnection(id: string): void {
    const c = this.getConnection(id)
    if (c?.passwordRef) this.setSecret(c.passwordRef, undefined)
    if (typeof c?.options?.sshPasswordRef === 'string') this.setSecret(c.options.sshPasswordRef, undefined)
    if (typeof c?.options?.sshPassphraseRef === 'string') this.setSecret(c.options.sshPassphraseRef, undefined)
    this.connections = this.connections.filter(c => c.id !== id)
    this.saveConnections()
  }

  /** 绑定凭据到 env(NAME) 引用：内存缓存 + AES-256-GCM 加密持久化；传入 undefined 表示清除 */
  setSecret(ref: string, secret: string | undefined): void {
    const name = envRefName(ref)
    if (!name) return
    if (typeof secret === 'string' && secret.length > 0) {
      this.secrets.set(name, secret)
      this.encryptedSecrets[name] = encryptSecret(secret, this.masterKey)
    } else {
      this.secrets.delete(name)
      delete this.encryptedSecrets[name]
    }
    this.saveCredentials()
  }

  /** 解析凭据引用：内存缓存 → 加密凭据库解密 → 注入的 CredentialResolver / 环境变量 */
  resolveRef(ref: string | undefined): string | undefined {
    if (!ref) return undefined
    const name = envRefName(ref)
    if (name) {
      if (this.secrets.has(name)) return this.secrets.get(name)
      const blob = this.encryptedSecrets[name]
      if (blob) {
        const plain = decryptSecret(blob, this.masterKey)
        if (plain !== undefined) return plain
      }
    }
    const value = this.resolveCredential(ref)
    return typeof value === 'string' ? value : undefined
  }

  /** 解析连接密码 */
  secretOf(config: DataSourceConfig): string | undefined {
    return this.resolveRef(config.passwordRef)
  }

  credentialResolved(config: DataSourceConfig): boolean {
    return Boolean(config.passwordRef) && this.secretOf(config) !== undefined
  }

  private requireGroup(id: string): DataSourceGroup {
    const g = this.groups.find(x => x.id === id)
    if (!g) throw new Error(t('err.groupNotFound', { id }))
    return g
  }

  private saveGroups(): void { writeJson(this.groupsFile, this.groups) }
  private saveConnections(): void { writeJson(this.connectionsFile, this.connections) }
  private saveCredentials(): void { writeJson(this.credentialsFile, this.encryptedSecrets) }
}

export function groupEnvOf(env: string): GroupEnv {
  return (['prod', 'staging', 'dev', 'custom'] as const).includes(env as GroupEnv) ? env as GroupEnv : 'custom'
}
