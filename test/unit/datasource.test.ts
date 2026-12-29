import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DataSourceService, UNGROUPED } from '../../src/host/services/datasource.ts'

const dirs: string[] = []
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'dbc-test-'))
  dirs.push(d)
  return d
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

describe('DataSourceService', () => {
  it('内置分组并可新建、重命名、排序', () => {
    const svc = new DataSourceService(tempDir())
    expect(svc.listGroups().map(g => g.env)).toEqual(['prod', 'staging', 'dev'])
    const g = svc.createGroup({ name: '数据分析', env: 'custom', color: '#c792ea' })
    svc.updateGroup(g.id, { name: 'BI 分组' })
    expect(svc.listGroups().find(x => x.id === g.id)?.name).toBe('BI 分组')
    const ids = svc.listGroups().map(x => x.id).reverse()
    svc.reorderGroups(ids)
    expect(svc.listGroups().map(x => x.id)).toEqual(ids)
  })

  it('连接只引用 groupId，删除分组时迁移连接而非删除', () => {
    const svc = new DataSourceService(tempDir())
    const dev = svc.listGroups().find(g => g.env === 'dev')!
    const prod = svc.listGroups().find(g => g.env === 'prod')!
    const c = svc.createConnection({ name: 'mysql-1', type: 'mysql', groupId: dev.id, host: '127.0.0.1', port: 3306 })
    svc.moveConnection(c.id, prod.id)
    expect(svc.groupOf(svc.requireConnection(c.id)).env).toBe('prod')
    const { moved } = svc.deleteGroup(prod.id, dev.id)
    expect(moved).toBe(1)
    expect(svc.requireConnection(c.id).groupId).toBe(dev.id)
  })

  it('凭据引用解析不暴露明文，未匹配分组归入未分组', () => {
    process.env.DSH_DB_TEST_PASSWORD = 'secret'
    const svc = new DataSourceService(tempDir())
    const c = svc.createConnection({
      name: 'pg', type: 'postgresql', groupId: 'missing',
      host: '127.0.0.1', port: 5432, passwordRef: 'env(DSH_DB_TEST_PASSWORD)',
    })
    expect(svc.groupOf(c)).toEqual(UNGROUPED)
    expect(svc.secretOf(c)).toBe('secret')
    expect(JSON.stringify(svc.listConnections())).not.toContain('secret')
    delete process.env.DSH_DB_TEST_PASSWORD
  })

  it('凭据加密持久化：明文不落盘、重启可自动解密、删除连接即清理', () => {
    const dir = tempDir()
    const svc = new DataSourceService(dir)
    const c = svc.createConnection({
      name: 'pg', type: 'postgresql', groupId: 'g-dev', host: '127.0.0.1', port: 5432,
    })
    const ref = `env(DSH_DB_${c.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_PASSWORD)`
    svc.setSecret(ref, 's3cr3t')
    svc.updateConnection(c.id, { passwordRef: ref })
    expect(svc.secretOf(svc.requireConnection(c.id))).toBe('s3cr3t')
    expect(svc.credentialResolved(svc.requireConnection(c.id))).toBe(true)

    const credentialsRaw = readFileSync(join(dir, 'credentials.json'), 'utf8')
    expect(credentialsRaw).not.toContain('s3cr3t')
    expect(credentialsRaw).toContain('enc:v1:')
    expect(readFileSync(join(dir, 'connections.json'), 'utf8')).not.toContain('s3cr3t')
    expect(JSON.stringify(svc.listConnections())).not.toContain('s3cr3t')

    // 模拟 DSH 进程重启：全新 DataSourceService 实例仍能解密
    const restarted = new DataSourceService(dir)
    expect(restarted.secretOf(restarted.requireConnection(c.id))).toBe('s3cr3t')
    expect(restarted.credentialResolved(restarted.requireConnection(c.id))).toBe(true)

    svc.deleteConnection(c.id)
    expect(svc.resolveRef(ref)).toBeUndefined()
    expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).not.toContain('enc:v1:')
  })

  it('本机主密钥不匹配时解密失败返回 undefined，不崩溃', () => {
    const dir = tempDir()
    const keyA = 'a'.repeat(64)
    const keyB = 'b'.repeat(64)
    process.env.DSH_DB_CLIENT_MASTER_KEY = keyA
    try {
      const svc = new DataSourceService(dir)
      const c = svc.createConnection({ name: 'pg', type: 'postgresql', groupId: 'g-dev', host: '127.0.0.1', port: 5432 })
      const ref = `env(DSH_DB_${c.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_PASSWORD)`
      svc.setSecret(ref, 'key-protected')
      svc.updateConnection(c.id, { passwordRef: ref })

      process.env.DSH_DB_CLIENT_MASTER_KEY = keyB
      const other = new DataSourceService(dir)
      expect(other.secretOf(other.requireConnection(c.id))).toBeUndefined()
      expect(other.credentialResolved(other.requireConnection(c.id))).toBe(false)
    } finally {
      delete process.env.DSH_DB_CLIENT_MASTER_KEY
    }
  })

  it('内存凭据优先于环境变量，缺失时返回 undefined', () => {
    process.env.DSH_DB_PRIORITY_TEST = 'from-env'
    const svc = new DataSourceService(tempDir())
    expect(svc.resolveRef('env(DSH_DB_PRIORITY_TEST)')).toBe('from-env')
    svc.setSecret('env(DSH_DB_PRIORITY_TEST)', 'from-memory')
    expect(svc.resolveRef('env(DSH_DB_PRIORITY_TEST)')).toBe('from-memory')
    svc.setSecret('env(DSH_DB_PRIORITY_TEST)', undefined)
    expect(svc.resolveRef('env(DSH_DB_PRIORITY_TEST)')).toBe('from-env')
    expect(svc.resolveRef('not-an-env-ref')).toBeUndefined()
    delete process.env.DSH_DB_PRIORITY_TEST
  })

  it('迁移旧版本误落盘的明文 password 到加密凭据库并从磁盘清除', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'connections.json'), JSON.stringify([{
      name: 'legacy-pg', type: 'postgresql', groupId: 'g-dev', host: '127.0.0.1', port: 5432,
      id: 'ds-legacy-1', passwordRef: 'env(DSH_DB_LEGACY_PASSWORD)', password: 'legacy-secret',
    }]))
    const svc = new DataSourceService(dir)
    expect(svc.secretOf(svc.requireConnection('ds-legacy-1'))).toBe('legacy-secret')
    expect(svc.credentialResolved(svc.requireConnection('ds-legacy-1'))).toBe(true)
    expect(readFileSync(join(dir, 'connections.json'), 'utf8')).not.toContain('legacy-secret')
    expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).not.toContain('legacy-secret')
    expect(JSON.stringify(svc.listConnections())).not.toContain('legacy-secret')
    expect(new DataSourceService(dir).secretOf(svc.requireConnection('ds-legacy-1'))).toBe('legacy-secret')
  })

  it('显式清空 passwordRef（值为 undefined 但 key 存在）时删除旧密文', () => {
    const dir = tempDir()
    const svc = new DataSourceService(dir)
    const c = svc.createConnection({ name: 'pg', type: 'postgresql', groupId: 'g-dev', host: '127.0.0.1', port: 5432 })
    const ref = `env(DSH_DB_${c.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_PASSWORD)`
    svc.setSecret(ref, 'old-secret')
    svc.updateConnection(c.id, { passwordRef: ref })
    expect(svc.resolveRef(ref)).toBe('old-secret')

    svc.updateConnection(c.id, { passwordRef: undefined })
    expect(svc.requireConnection(c.id).passwordRef).toBeUndefined()
    expect(svc.resolveRef(ref)).toBeUndefined()
    expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).not.toContain('enc:v1:')
  })

  it('重新加载持久化数据', () => {
    const dir = tempDir()
    const a = new DataSourceService(dir)
    a.createConnection({ name: 'redis', type: 'redis', groupId: 'g-dev', host: '127.0.0.1', port: 6379 })
    const b = new DataSourceService(dir)
    expect(b.listConnections()).toHaveLength(1)
  })
})
