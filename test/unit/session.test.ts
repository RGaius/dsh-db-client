import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { MysqlSession } from '../../src/host/drivers/mysql.ts'
import { PostgresSession } from '../../src/host/drivers/postgres.ts'
import { DamengSession, metaColumns } from '../../src/host/drivers/dameng.ts'
import { RedisSession } from '../../src/host/drivers/redis.ts'
import { hostKeyMatches, sshHostKeyFingerprint } from '../../src/host/services/ssh-tunnel.ts'

const endpoint = { host: '127.0.0.1', port: 1, close: async () => {} }
const execOpts = { maxRows: 10, timeoutMs: 1000, autoCommit: true }

describe('MysqlSession dialect propagation', () => {
  it('uses driver dialect for DDL header/result and column type normalization', async () => {
    const conn: any = {
      threadId: 1,
      on() {},
      async end() {},
      async query(sql: any) {
        const text = typeof sql === 'string' ? sql : sql.sql
        if (/information_schema\.tables/.test(text)) return [[{ table_type: 'TABLE' }], undefined]
        if (/^SHOW CREATE TABLE/.test(text)) {
          return [[{ 'Create Table': 'CREATE TABLE `shop`.`orders` (\n  `id` bigint NOT NULL\n)' }], undefined]
        }
        if (/SELECT \* FROM/.test(text)) return [[{ created: 0 }], [{ name: 'created', type: 12 }]]
        return [[], []]
      },
    }
    const session = new MysqlSession(
      's1', 'c1', 'tidb', true, conn, endpoint,
      async () => { throw new Error('not used') }, 'TiDB',
    )
    const ddl = await session.getTableDdl({ schema: 'shop', table: 'orders' })
    expect(ddl.dialect).toBe('TiDB')
    expect(ddl.ddl).toContain('-- TiDB · shop.orders')
    expect(ddl.ddl).toContain('CREATE TABLE `shop`.`orders`')

    const res = await session.exec(
      { text: 'SELECT * FROM `shop`.`orders`', startLine: 1, endLine: 1, dialect: 'TiDB' },
      execOpts,
    )
    expect(res.columns).toEqual([['created', 'datetime']])
    expect(res.rows).toEqual([[0]])
  })
})

describe('PostgresSession openGauss / Kingbase compatibility', () => {
  it('falls back when attidentity/attgenerated are missing and keeps driver dialect', async () => {
    let modernAttempts = 0
    const client: any = {
      on() {},
      async query(sql: any) {
        const text = typeof sql === 'string' ? sql : sql.text
        if (/a\.attidentity/.test(text)) {
          modernAttempts++
          throw Object.assign(new Error('column a.attidentity does not exist'), { code: '42703' })
        }
        if (/FROM pg_index i/.test(text)) {
          return {
            rows: [
              { column_name: 'b', attnum: 2, indkey: '2 1' },
              { column_name: 'a', attnum: 1, indkey: '2 1' },
            ],
          }
        }
        if (/c\.relkind/.test(text)) return { rows: [{ relkind: 'r', comment: '订单表' }] }
        if (/FROM pg_attribute a/.test(text)) {
          return {
            rows: [{
              attname: '编号', data_type: 'bigint', attnotnull: true,
              attidentity: null, attgenerated: null, default_expr: null, comment: null,
            }],
          }
        }
        if (/pg_constraint/.test(text)) return { rows: [] }
        if (/pg_indexes/.test(text)) return { rows: [] }
        return { rows: [] }
      },
    }
    const session = new PostgresSession(
      's2', 'c2', 'opengauss', true, client, endpoint,
      async () => { throw new Error('not used') }, 'openGauss',
    )
    const ddl = await session.getTableDdl({ schema: 'public', table: '订单表' })
    expect(ddl.dialect).toBe('openGauss')
    expect(ddl.ddl).toContain('-- openGauss · public.订单表')
    expect(ddl.ddl).toContain('"编号" bigint NOT NULL')
    expect(modernAttempts).toBe(1)

    // 第二次请求复用已探测结果，不再尝试 PG 10+ 列
    const again = await session.getTableDdl({ schema: 'public', table: '订单表' })
    expect(again.dialect).toBe('openGauss')
    expect(modernAttempts).toBe(1)

    // 复合主键顺序按 indkey 中的位置排序（不依赖 PG 9.5+ 的 array_position）
    expect(await session.getPrimaryKeyColumns({ schema: 'public', table: '订单表' })).toEqual(['b', 'a'])

    const res = await session.exec(
      { text: 'SELECT * FROM orders', startLine: 1, endLine: 1, dialect: 'openGauss' },
      execOpts,
    )
    expect(res.columns ?? []).toEqual([])
  })
})

describe('DamengSession metadata and connection health', () => {
  it('normalizes extended metadata dbType / dbTypeName', () => {
    expect(metaColumns({
      metaData: [{ name: 'ID', dbType: 8 }, { name: 'NAME', dbTypeName: 'VARCHAR2' }],
    })).toEqual([['ID', 'bigint'], ['NAME', 'varchar2']])
    expect(metaColumns({ metaData: [[{ name: 'CREATED', dbType: 16 }]] }))
      .toEqual([['CREATED', 'datetime']])
    expect(metaColumns({ metaData: [{ name: 'NO_TYPE' }] })).toEqual([['NO_TYPE', '']])
  })

  it('requests extended metadata and marks the session broken on connection loss', async () => {
    let capturedOptions: Record<string, unknown> | undefined
    let fail = false
    const conn: any = {
      async execute(_sql: string, _params: unknown[], options: Record<string, unknown>) {
        capturedOptions = options
        if (fail) throw new Error('connection is closed')
        return { rows: [[7]], metaData: [{ name: 'ID', dbType: 7 }], rowsAffected: 0 }
      },
      async ping() {},
      async close() {},
      async commit() {},
      async rollback() {},
    }
    const dmdb = { OUT_FORMAT_ARRAY: 4001, OUT_FORMAT_OBJECT: 4002 }
    const session = new DamengSession('s3', 'c3', 'dameng', true, dmdb, conn, endpoint)
    const ok = await session.exec(
      { text: 'SELECT * FROM dual', startLine: 1, endLine: 1, dialect: 'Dameng' },
      execOpts,
    )
    expect(ok.columns).toEqual([['ID', 'int']])
    expect(capturedOptions?.extendedMetaData).toBe(true)
    expect(session.isBroken()).toBe(false)

    fail = true
    const bad = await session.exec(
      { text: 'SELECT * FROM dual', startLine: 1, endLine: 1, dialect: 'Dameng' },
      execOpts,
    )
    expect(bad.error?.message).toContain('connection is closed')
    expect(session.isBroken()).toBe(true)
    expect(session.brokenReason()).toContain('connection is closed')
  })

  it('pings idle sessions to detect half-open connections', async () => {
    let pings = 0
    const conn: any = {
      async ping() {
        pings++
        throw new Error('socket hang up')
      },
    }
    const dmdb = { OUT_FORMAT_ARRAY: 4001, OUT_FORMAT_OBJECT: 4002 }
    const idle = new DamengSession('s4', 'c4', 'dameng', true, dmdb, conn, endpoint)
    ;(idle as any).lastUsedAt = Date.now() - 60_000
    expect(await idle.verifyAlive()).toBe(false)
    expect(pings).toBe(1)
    expect(idle.isBroken()).toBe(true)

    const fresh = new DamengSession('s5', 'c5', 'dameng', true, dmdb, conn, endpoint)
    expect(await fresh.verifyAlive()).toBe(true)
    expect(pings).toBe(1)
  })
})

describe('SSH host key fingerprint verification', () => {
  it('matches SHA256 base64 fingerprints with optional prefix / padding', () => {
    const key = Buffer.from('test-ssh-host-key')
    const fp = sshHostKeyFingerprint(key)
    expect(fp).toBe(createHash('sha256').update(key).digest('base64').replace(/=+$/, ''))
    expect(hostKeyMatches(key, `SHA256:${fp}`)).toBe(true)
    expect(hostKeyMatches(key, ` ${fp}== `)).toBe(true)
    expect(hostKeyMatches(key, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(false)
    expect(hostKeyMatches(key, '')).toBe(false)
  })
})

describe('RedisSession command dispatch', () => {
  const stmt = (text: string) => ({ text, startLine: 1, endLine: 1, dialect: 'Redis' })
  function makeSession(call: (cmd: string, ...args: string[]) => Promise<unknown>) {
    const client: any = {
      on() {},
      call: vi.fn(call),
      // ioredis 5 的 sendCommand 需要 Command 对象；传数组会抛 toLowerCase 错误（真实 Redis 冒烟发现）
      sendCommand: vi.fn(() => { throw new Error('sendCommand must not be used with raw arg arrays') }),
      type: vi.fn(async () => 'hash'),
      ttl: vi.fn(async () => 120),
      hlen: vi.fn(async () => 2),
      hscan: vi.fn(async () => ['0', ['f1', 'v1', 'f2', 'v2']]),
    }
    return { session: new RedisSession('s1', 'c1', 'redis', true, client), client }
  }

  it('dispatches raw commands through client.call(cmd, ...args)', async () => {
    const { session, client } = makeSession(async (cmd) => {
      if (cmd === 'GET') return 'hello'
      if (cmd === 'HSET') return 2
      if (cmd === 'SMOKE') return null
      return 'OK'
    })
    const get = await session.exec(stmt('GET smoke:string'), execOpts)
    expect(client.call).toHaveBeenCalledWith('GET', 'smoke:string')
    expect(client.sendCommand).not.toHaveBeenCalled()
    expect(get.columns).toEqual([['value', 'string']])
    expect(get.rows).toEqual([['hello']])

    const hset = await session.exec(stmt('HSET smoke:hash f1 v1 f2 v2'), execOpts)
    expect(hset.affectedRows).toBe(2)

    const nil = await session.exec(stmt('SMOKE missing'), execOpts)
    expect(nil.rowCount).toBe(0)
  })

  it('reads key structure for DDL via call()', async () => {
    const { session, client } = makeSession(async () => 'OK')
    const ddl = await session.getTableDdl({ table: 'smoke:hash' })
    expect(ddl.kind).toBe('key')
    expect(ddl.dialect).toBe('Redis')
    expect(ddl.ddl).toContain('smoke:hash')
    expect(client.call).toHaveBeenCalledWith('OBJECT', 'ENCODING', 'smoke:hash')
    expect(client.sendCommand).not.toHaveBeenCalled()
  })
})

describe('MysqlSession MySQL 8 information_schema label casing', () => {
  it('reads uppercase column labels (TABLE_NAME/COLUMN_NAME) from MySQL 8', async () => {
    const conn: any = {
      threadId: 1,
      on() {},
      async end() {},
      async query(sql: any) {
        const text = typeof sql === 'string' ? sql : sql.sql
        if (/column_key = 'PRI'/.test(text)) return [[{ COLUMN_NAME: 'id' }], []]
        if (/SELECT table_name AS table_name, table_type AS table_type/.test(text)) {
          return [[{ TABLE_NAME: 'orders', TABLE_TYPE: 'BASE TABLE' }], []]
        }
        if (/SELECT column_name AS column_name, data_type AS data_type/.test(text)) {
          return [[{ COLUMN_NAME: 'id', DATA_TYPE: 'int' }], []]
        }
        if (/SELECT column_name AS column_name FROM information_schema\.columns/.test(text)) {
          return [[{ COLUMN_NAME: 'name' }], []]
        }
        if (/SELECT table_type AS table_type/.test(text)) return [[{ TABLE_TYPE: 'BASE TABLE' }], []]
        if (/^SHOW CREATE TABLE/.test(text)) {
          return [[{ 'Create Table': 'CREATE TABLE `orders` (`id` int)' }], []]
        }
        if (/^SELECT \* FROM/.test(text)) return [[{ id: 1 }], [{ name: 'id', type: 3 }]]
        return [[], []]
      },
    }
    const session = new MysqlSession(
      's8', 'c8', 'mysql', true, conn, endpoint,
      async () => { throw new Error('not used') }, 'MySQL',
    )
    expect(await session.getPrimaryKeyColumns({ schema: 'shop', table: 'orders' })).toEqual(['id'])
    expect(await session.getMetadata(['shop'])).toEqual([{ name: 'orders', kind: 'table' }])
    expect(await session.getMetadata(['shop', 'orders'])).toEqual([{ name: 'id', kind: 'column', type: 'int' }])
    const ddl = await session.getTableDdl({ schema: 'shop', table: 'orders' })
    expect(ddl.ddl).toContain('CREATE TABLE `orders`')
    const data = await session.readTableData({ schema: 'shop', table: 'orders' }, { limit: 10, search: 'a' })
    expect(data.rows).toEqual([[1]])
  })
})
