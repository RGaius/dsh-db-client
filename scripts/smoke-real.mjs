#!/usr/bin/env node
/**
 * 真实数据库冒烟脚本（针对独立服务 http://127.0.0.1:<PORT>/api/dsh-db-client）。
 *
 * 用法：
 *   DBC_BASE=http://127.0.0.1:3200/api/dsh-db-client node scripts/smoke-real.mjs [target...]
 *   target 取值：postgres mysql redis opengauss tidb（缺省为全部）
 *
 * 连接参数可用环境变量覆盖：
 *   SMOKE_PG_HOST / SMOKE_PG_PORT / SMOKE_PG_USER / SMOKE_PG_PASS / SMOKE_PG_DB
 *   SMOKE_MYSQL_HOST / SMOKE_MYSQL_PORT / SMOKE_MYSQL_USER / SMOKE_MYSQL_PASS / SMOKE_MYSQL_DB
 *   SMOKE_REDIS_HOST / SMOKE_REDIS_PORT / SMOKE_REDIS_PASS
 *   SMOKE_OG_HOST / SMOKE_OG_PORT / SMOKE_OG_USER / SMOKE_OG_PASS / SMOKE_OG_DB
 *   SMOKE_TIDB_HOST / SMOKE_TIDB_PORT / SMOKE_TIDB_USER / SMOKE_TIDB_PASS / SMOKE_TIDB_DB（缺省 smoke_db，需预先执行 CREATE DATABASE smoke_db）
 *
 * 本地 Docker 启动示例（Apple Silicon arm64、Docker Desktop 29.x 已验证）：
 *   postgres:     docker run -d --name dbc-smoke-pg -e POSTGRES_PASSWORD=smoke_pass -e POSTGRES_USER=smoke -e POSTGRES_DB=smoke_db -p 55432:5432 postgres:16
 *   mysql:        docker run -d --name dbc-smoke-mysql -e MYSQL_ROOT_PASSWORD=smoke_pass -e MYSQL_DATABASE=smoke_db -p 53306:3306 mysql:8.4
 *   redis:        docker run -d --name dbc-smoke-redis -p 56379:6379 redis:7-alpine redis-server --requirepass smoke_redis_pass
 *   opengauss:    docker run -d --privileged=true --name dbc-smoke-opengauss -e GS_PASSWORD=Smoke@Passw0rd1 -p 55433:5432 opengauss/opengauss:5.0.0
 *   tidb（先 docker network create dbc-tidb-net，pd/tikv/tidb 使用 --network-alias pd/tikv/tidb，tidb 映射 -p 14000:4000）：
 *     pd:   pingcap/pd:v7.5.0 --name=pd --data-dir=/data/pd --client-urls=http://0.0.0.0:2379 --advertise-client-urls=http://pd:2379 --peer-urls=http://0.0.0.0:2380 --advertise-peer-urls=http://pd:2380 --initial-cluster=pd=http://pd:2380
 *     tikv: pingcap/tikv:v7.5.0 --addr=0.0.0.0:20160 --advertise-addr=tikv:20160 --status-addr=0.0.0.0:20180 --data-dir=/data/tikv --pd=pd:2379
 *     tidb: pingcap/tidb:v7.5.0 --store=tikv --path=pd:2379 --advertise-address=0.0.0.0 --status=10080 -L warn
 */
const BASE = process.env.DBC_BASE ?? 'http://127.0.0.1:3200/api/dsh-db-client'

let passed = 0
let failed = 0
const failures = []

function ok(cond, label, detail) {
  if (cond) {
    passed++
    console.log(`  PASS  ${label}`)
  } else {
    failed++
    failures.push(label)
    const suffix = detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}`
    console.log(`  FAIL  ${label}${suffix}`)
  }
}

async function req(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  return { status: res.status, data }
}

async function api(method, path, body) {
  const r = await req(method, path, body)
  if (r.status >= 400 && r.status !== 409) {
    throw new Error(`${method} ${path} -> HTTP ${r.status}: ${typeof r.data === 'string' ? r.data : JSON.stringify(r.data)}`)
  }
  return r
}

/** 执行 SQL；若首次被高危闸门拦截（409 needsConfirm），自动带 confirmToken 重试并记录。 */
async function execSql(connectionId, consoleId, sql, extra = {}) {
  let r = await req('POST', '/exec', { connectionId, consoleId, sql, ...extra })
  let firstBlocked = false
  let confirmed = false
  if (r.status === 409 && r.data.needsConfirm && r.data.confirmToken) {
    firstBlocked = true
    confirmed = true
    r = await req('POST', '/exec', { connectionId, consoleId, sql, confirmToken: r.data.confirmToken, ...extra })
  }
  if (r.data && r.data.blocked && r.data.needsConfirm === undefined) firstBlocked = true
  return { ...r, firstBlocked, confirmed }
}

async function safeDelete(path) {
  try { await req('DELETE', path) } catch { /* best-effort cleanup */ }
}

function q(ident) { return `"${String(ident).replace(/"/g, '""')}"` }
function qb(ident) { return '`' + String(ident).replace(/`/g, '``') + '`' }
function qi(t, ident) { return t.quote === 'mysql' ? qb(ident) : q(ident) }

// ---------------------------------------------------------------------------
// SQL 后端通用冒烟（PostgreSQL / openGauss / TiDB / MySQL 协议）
// ---------------------------------------------------------------------------
async function runSqlTarget(t) {
  console.log(`\n=== ${t.label} (${t.type}) ${t.host}:${t.port}/${t.db} ===`)
  const created = await api('POST', '/connections', {
    name: `smoke-${t.type}`,
    type: t.type,
    host: t.host,
    port: t.port,
    username: t.user,
    password: t.pass,
    database: t.db,
    ...(t.extraConn ?? {}),
  })
  const connId = created.data.id
  ok(typeof connId === 'string' && connId.length > 0, '创建连接')
  if (!connId) return
  const consoleId = `smoke-${t.type}-${Date.now()}`
  const schema = t.schema
  const table = t.table
  const qualified = `${qi(t, schema)}.${qi(t, table)}`

  try {
    // 1. 连接测试
    const tested = await api('POST', '/test-connection', { connectionId: connId })
    ok(tested.data.ok === true, 'test-connection 成功', tested.data)
    ok(typeof tested.data.version === 'string' && tested.data.version.length > 0, '返回数据库版本', tested.data.version)
    if (tested.data.ok) console.log(`        version: ${String(tested.data.version).split('\n')[0].slice(0, 110)} (${tested.data.latencyMs}ms)`)

    // 2. 高危确认闸门 + 建表
    const dropOld = await execSql(connId, consoleId, `DROP TABLE IF EXISTS ${qualified}`)
    ok(dropOld.status === 200 && dropOld.confirmed, 'DROP TABLE 首次触发高危确认，带 token 后成功',
      dropOld.data.blockReason ?? dropOld.data.results?.[0]?.error)
    ok(!dropOld.data.results?.[0]?.error, 'DROP TABLE 执行无错误', dropOld.data.results?.[0]?.error)

    const create = await execSql(connId, consoleId,
      `CREATE TABLE ${qualified} (id INT PRIMARY KEY, name VARCHAR(64), amount DECIMAL(12,2), created_at TIMESTAMP)`)
    ok(create.status === 200 && !create.data.results?.[0]?.error, 'CREATE TABLE 成功',
      create.data.blockReason ?? create.data.results?.[0]?.error)
    ok(!create.data.results?.[0]?.error, 'CREATE TABLE 无错误', create.data.results?.[0]?.error)

    // 3. 写入与查询（含中文内容）
    const ins = await execSql(connId, consoleId,
      `INSERT INTO ${qualified} (id, name, amount, created_at) VALUES ` +
      `(1, 'alpha', 10.50, '2026-01-01 00:00:00'), ` +
      `(2, 'beta', 20.25, '2026-01-02 00:00:00'), ` +
      `(3, '中文名称', 30.00, '2026-01-03 00:00:00')`)
    ok(!ins.data.results?.[0]?.error && ins.data.results?.[0]?.affectedRows === 3, 'INSERT 3 行', ins.data.results?.[0])

    const sel = await execSql(connId, consoleId, `SELECT id, name, amount FROM ${qualified} ORDER BY id`)
    const selRes = sel.data.results?.[0]
    ok(selRes?.rows?.length === 3, 'SELECT 返回 3 行', selRes?.error ?? selRes?.rows?.length)
    ok(selRes?.columns?.length === 3 && selRes.columns.every(([, ty]) => Boolean(ty)), '返回 all columns with types', selRes?.columns)
    ok(selRes?.rows?.[2]?.[1] === '中文名称', '中文数据读回一致', selRes?.rows?.[2])

    // 可编辑结果（SELECT * 带主键）
    const editableSel = await execSql(connId, consoleId, `SELECT * FROM ${qualified} ORDER BY id`)
    const editableRes = editableSel.data.results?.[0]
    ok(editableRes?.editable?.primaryKeys?.includes('id'), 'SELECT * 识别可编辑与主键', editableRes?.editable)

    // 4. 元数据三级
    const metaTop = await api('GET', `/metadata/${connId}`)
    ok(Array.isArray(metaTop.data) && metaTop.data.some(n => n.name === t.firstMetaName && n.kind === t.firstMetaKind),
      `元数据一级为 ${t.firstMetaKind} 且包含 ${t.firstMetaName}`, metaTop.data?.slice?.(0, 12))

    const metaTables = await api('GET', `/metadata/${connId}?scope=${encodeURIComponent(schema)}`)
    ok((metaTables.data ?? []).some(n => n.name === table && n.kind === 'table'), '元数据包含表', metaTables.data)

    const metaCols = await api('GET', `/metadata/${connId}?scope=${encodeURIComponent(schema)},${encodeURIComponent(table)}`)
    ok((metaCols.data ?? []).some(n => n.name === 'name' && n.kind === 'column' && n.type), '元数据包含列与类型', metaCols.data)

    // 5. 表数据分页 / 游标 / 偏移 / 搜索 / 计数
    const tdBase = `/table-data?consoleId=${encodeURIComponent(consoleId)}&connectionId=${connId}` +
      `&schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`
    const p1 = await api('GET', `${tdBase}&limit=2&count=1`)
    ok(p1.data.rows?.length === 2, '分页第一页 limit=2 返回 2 行', p1.data.rows?.length ?? p1.data.error)
    ok(p1.data.hasMore === true, '分页第一页 hasMore=true', p1.data.hasMore)
    ok(p1.data.totalRows === 3, 'count=1 返回 totalRows=3', p1.data.totalRows)

    if (p1.data.nextCursor !== undefined && p1.data.nextCursor !== null) {
      const cur = encodeURIComponent(JSON.stringify(p1.data.nextCursor))
      const p2 = await api('GET', `${tdBase}&limit=2&cursor=${cur}`)
      ok(p2.data.rows?.length === 1 && p2.data.rows[0][0] === 3, '游标翻页返回第 3 行', p2.data.rows ?? p2.data.error)
    } else {
      ok(false, '游标翻页 nextCursor 缺失')
    }

    const offsetPage = await api('GET', `${tdBase}&limit=1&offset=1`)
    ok(offsetPage.data.rows?.length === 1 && offsetPage.data.rows[0][0] === 2, 'offset=1 返回 id=2', offsetPage.data.rows ?? offsetPage.data.error)

    const search = await api('GET', `${tdBase}&limit=10&search=${encodeURIComponent('beta')}`)
    ok(search.data.rows?.length === 1 && search.data.rows[0][1] === 'beta', 'search=beta 过滤正确', search.data.rows ?? search.data.error)

    const searchUnicode = await api('GET', `${tdBase}&limit=10&search=${encodeURIComponent('中文')}`)
    ok(searchUnicode.data.rows?.length === 1 && searchUnicode.data.rows[0][1] === '中文名称', '中文 search 过滤正确', searchUnicode.data.rows ?? searchUnicode.data.error)

    // 6. DDL 查看
    const ddl = await api('GET', `/table-ddl?connectionId=${connId}&schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`)
    ok(!ddl.data.error && /CREATE TABLE/i.test(ddl.data.ddl ?? ''), 'table-ddl 返回 CREATE TABLE', ddl.data.error)
    ok((ddl.data.ddl ?? '').split('\n')[0].includes(`-- ${t.ddlLabel} ·`), `DDL 头部方言为 ${t.ddlLabel}`, (ddl.data.ddl ?? '').split('\n')[0])
    ok(/PRIMARY KEY/i.test(ddl.data.ddl ?? ''), 'DDL 包含 PRIMARY KEY', (ddl.data.ddl ?? '').slice(0, 400))
    ok(ddl.data.dialect === t.ddlLabel, `table-ddl dialect 字段为 ${t.ddlLabel}`, ddl.data.dialect)

    // 7. 行级编辑 row-mutate
    const upd = await api('POST', '/row-mutate', {
      consoleId, connectionId: connId, action: 'update', schema, table,
      values: { name: 'beta-edited' }, keyValues: { id: 2 },
    })
    ok(upd.status === 200 && !upd.data.error, 'row-mutate update 成功', upd.data.error)
    const updCheck = await execSql(connId, consoleId, `SELECT name FROM ${qualified} WHERE id = 2`)
    ok(updCheck.data.results?.[0]?.rows?.[0]?.[0] === 'beta-edited', 'update 已生效',
      updCheck.data.results?.[0]?.rows ?? updCheck.data.results?.[0]?.error)

    const insRow = await api('POST', '/row-mutate', {
      consoleId, connectionId: connId, action: 'insert', schema, table,
      values: { id: 4, name: 'delta', amount: 4.5, created_at: '2026-01-04 00:00:00' },
    })
    ok(insRow.status === 200 && !insRow.data.error, 'row-mutate insert 成功', insRow.data.error)
    const insCheck = await execSql(connId, consoleId, `SELECT COUNT(*) FROM ${qualified} WHERE id = 4`)
    ok(Number(insCheck.data.results?.[0]?.rows?.[0]?.[0]) === 1, 'insert 已生效', insCheck.data.results?.[0]?.rows)

    const delRow = await api('POST', '/row-mutate', {
      consoleId, connectionId: connId, action: 'delete', schema, table, keyValues: { id: 4 },
    })
    ok(delRow.status === 200 && !delRow.data.error, 'row-mutate delete 成功', delRow.data.error)
    const delCheck = await execSql(connId, consoleId, `SELECT COUNT(*) FROM ${qualified} WHERE id = 4`)
    ok(Number(delCheck.data.results?.[0]?.rows?.[0]?.[0]) === 0, 'delete 已生效', delCheck.data.results?.[0]?.rows)

    // 8. 事务回滚
    await api('POST', '/tx', { consoleId, action: 'begin' })
    const txIns = await execSql(connId, consoleId, `INSERT INTO ${qualified} (id, name) VALUES (99, 'tx-rollback')`, { autoCommit: false })
    ok(!txIns.data.results?.[0]?.error, '事务内 INSERT 成功', txIns.data.results?.[0]?.error)
    await api('POST', '/tx', { consoleId, action: 'rollback' })
    const txCheck = await execSql(connId, consoleId, `SELECT id FROM ${qualified} WHERE id = 99`)
    ok(txCheck.data.results?.[0]?.rows?.length === 0, '事务回滚后行不存在', txCheck.data.results?.[0]?.rows ?? txCheck.data.results?.[0]?.error)

    // 9. 只读组拦截
    const grp = await api('POST', '/groups', { name: `smoke-ro-${t.type}-${Date.now()}`, env: 'prod', color: '#ef4444' })
    const gid = grp.data.id
    await api('PATCH', `/groups/${encodeURIComponent(gid)}`, { readOnly: true })
    await api('PATCH', `/connections/${connId}`, { groupId: gid })
    const blocked = await execSql(connId, consoleId, `INSERT INTO ${qualified} (id, name) VALUES (100, 'blocked')`)
    ok(blocked.data.blocked === true && /只读/.test(String(blocked.data.blockReason ?? '')), '只读组拦截写语句', blocked.data.blockReason)
    await api('PATCH', `/connections/${connId}`, { groupId: 'ungrouped' })
    await safeDelete(`/groups/${encodeURIComponent(gid)}`)
    // 切换分组可能断开会话，重新 open 控制台会话
    await api('POST', '/session/open', { consoleId, connectionId: connId })

    // 10. 方言高危闸门（PG 家族）
    if (t.pgFamily) {
      const doBlock = await req('POST', '/exec', {
        connectionId: connId, consoleId, sql: 'DO $$ BEGIN PERFORM 1; END $$;',
      })
      ok(doBlock.status === 409 && doBlock.data.needsConfirm === true, 'DO 匿名块触发高危确认', doBlock.data.blockReason)
      const into = await req('POST', '/exec', {
        connectionId: connId, consoleId, sql: `SELECT * INTO ${qi(t, `${table}_copy`)} FROM ${qualified}`,
      })
      ok(into.status === 409 && into.data.needsConfirm === true, 'SELECT ... INTO 触发高危确认', into.data.blockReason)
    }

    // 11. 服务端 CSV 导出
    const csvRes = await fetch(`${BASE}/table-data/export?consoleId=${encodeURIComponent('exp-' + t.type)}` +
      `&connectionId=${connId}&schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}&limit=100`)
    const csvText = await csvRes.text()
    ok(csvRes.status === 200 && (csvRes.headers.get('content-type') ?? '').includes('text/csv'), 'CSV 导出 200 text/csv')
    const csvLines = csvText.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
    ok(csvLines[0] === 'id,name,amount,created_at' && csvLines.length === 4, 'CSV 表头与数据行正确', csvLines.slice(0, 5))

    // 12. 中文（Unicode）标识符：建表 / 读写 / 行编辑 / DDL
    const cnTable = `中文表_${t.type}`
    const cnQ = `${qi(t, schema)}.${qi(t, cnTable)}`
    await execSql(connId, consoleId, `DROP TABLE IF EXISTS ${cnQ}`)
    const cnCreate = await execSql(connId, consoleId,
      `CREATE TABLE ${cnQ} (${qi(t, '编号')} INT PRIMARY KEY, ${qi(t, '名称')} VARCHAR(32))`)
    ok(!cnCreate.data.results?.[0]?.error, '中文标识符建表成功', cnCreate.data.results?.[0]?.error)
    const cnIns = await execSql(connId, consoleId,
      `INSERT INTO ${cnQ} (${qi(t, '编号')}, ${qi(t, '名称')}) VALUES (1, '甲')`)
    ok(!cnIns.data.results?.[0]?.error, '中文列名 INSERT 成功', cnIns.data.results?.[0]?.error)
    const cnData = await api('GET', `/table-data?consoleId=${encodeURIComponent(consoleId)}&connectionId=${connId}` +
      `&schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(cnTable)}&limit=10`)
    ok(cnData.data.rows?.length === 1 && cnData.data.rows[0][1] === '甲', '中文表 table-data 读取', cnData.data.error ?? cnData.data.rows)
    const cnUpd = await api('POST', '/row-mutate', {
      consoleId, connectionId: connId, action: 'update', schema, table: cnTable,
      values: { 名称: '乙' }, keyValues: { 编号: 1 },
    })
    ok(!cnUpd.data.error, '中文列 row-mutate update 成功', cnUpd.data.error)
    const cnUpdCheck = await execSql(connId, consoleId, `SELECT ${qi(t, '名称')} FROM ${cnQ} WHERE ${qi(t, '编号')} = 1`)
    ok(cnUpdCheck.data.results?.[0]?.rows?.[0]?.[0] === '乙', '中文列 update 已生效', cnUpdCheck.data.results?.[0]?.rows ?? cnUpdCheck.data.results?.[0]?.error)
    const cnDdl = await api('GET', `/table-ddl?connectionId=${connId}&schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(cnTable)}`)
    ok(!cnDdl.data.error && (cnDdl.data.ddl ?? '').includes(cnTable), '中文表 DDL 生成', cnDdl.data.error)
    await execSql(connId, consoleId, `DROP TABLE IF EXISTS ${cnQ}`)

    // 13. 会话关闭
    await api('POST', '/session/close', { consoleId })
    ok(true, '会话关闭')
  } finally {
    await safeDelete(`/connections/${connId}`)
  }
}

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------
async function runRedis(t) {
  console.log(`\n=== Redis ${t.host}:${t.port} ===`)
  const created = await api('POST', '/connections', {
    name: 'smoke-redis', type: 'redis', host: t.host, port: t.port, password: t.pass, database: '0',
  })
  const connId = created.data.id
  ok(typeof connId === 'string', '创建连接')
  if (!connId) return
  const consoleId = `smoke-redis-${Date.now()}`
  const exec = (sql) => execSql(connId, consoleId, sql)

  try {
    const tested = await api('POST', '/test-connection', { connectionId: connId })
    ok(tested.data.ok === true, 'test-connection 成功', tested.data)
    ok(/^\d+\.\d+/.test(String(tested.data.version ?? '')), '返回 Redis 版本号', tested.data.version)

    // 幂等前置清理：DEL 属高危命令，需带确认 token
    await execSql(connId, consoleId, 'DEL smoke:string smoke:counter smoke:hash smoke:list smoke:zset smoke:blocked')

    const set = await exec('SET smoke:string "hello world"')
    ok(!set.data.results?.[0]?.error, 'SET 执行成功', set.data.results?.[0]?.error)
    const get = await exec('GET smoke:string')
    ok(get.data.results?.[0]?.rows?.[0]?.[0] === 'hello world', 'GET 读回一致', get.data.results?.[0]?.rows ?? get.data.results?.[0]?.error)
    const num = await exec('SET smoke:counter 42')
    ok(!num.data.results?.[0]?.error, 'SET 数字值成功', num.data.results?.[0]?.error)
    const hset = await exec('HSET smoke:hash f1 v1 f2 v2')
    ok(hset.data.results?.[0]?.affectedRows === 2, 'HSET 返回新增字段数 2', hset.data.results?.[0])
    const rpush = await exec('RPUSH smoke:list a b c')
    ok(rpush.data.results?.[0]?.affectedRows === 3, 'RPUSH 返回长度 3', rpush.data.results?.[0])
    const zadd = await exec('ZADD smoke:zset 1 one 2 two')
    ok(zadd.data.results?.[0]?.affectedRows === 2, 'ZADD 返回 2', zadd.data.results?.[0])

    const metaTop = await api('GET', `/metadata/${connId}`)
    ok(Array.isArray(metaTop.data) && metaTop.data.length === 16 && metaTop.data[0].kind === 'db', '元数据返回 db0..db15', metaTop.data?.slice?.(0, 3))
    const metaKeys = await api('GET', `/metadata/${connId}?scope=db0`)
    const keyNames = (metaKeys.data ?? []).map(n => n.name)
    ok(keyNames.includes('smoke:string') && keyNames.includes('smoke:hash'), '键空间包含 smoke:string / smoke:hash', keyNames)
    ok((metaKeys.data ?? []).find(n => n.name === 'smoke:list')?.type?.startsWith('list'), 'list 键标注类型', (metaKeys.data ?? []).find(n => n.name === 'smoke:list'))

    const ddl = await api('GET', `/table-ddl?connectionId=${connId}&table=${encodeURIComponent('smoke:hash')}&kind=key`)
    ok(!ddl.data.error && (ddl.data.ddl ?? '').includes('smoke:hash'), 'Redis 键 DDL 生成', ddl.data.error ?? (ddl.data.ddl ?? '').slice(0, 200))
    ok(ddl.data.dialect === 'Redis' && ddl.data.kind === 'key', 'Redis DDL dialect/kind 正确', { dialect: ddl.data.dialect, kind: ddl.data.kind })

    // 只读组拦截
    const grp = await api('POST', '/groups', { name: `smoke-ro-redis-${Date.now()}`, env: 'prod', color: '#ef4444' })
    await api('PATCH', `/groups/${encodeURIComponent(grp.data.id)}`, { readOnly: true })
    await api('PATCH', `/connections/${connId}`, { groupId: grp.data.id })
    const blocked = await exec('SET smoke:blocked 1')
    ok(blocked.data.blocked === true, '只读组拦截 Redis 写命令', blocked.data.blockReason)
    await api('PATCH', `/connections/${connId}`, { groupId: 'ungrouped' })
    await safeDelete(`/groups/${encodeURIComponent(grp.data.id)}`)

    // Redis 不支持事务
    const tx = await req('POST', '/tx', { consoleId, action: 'begin' })
    ok(tx.status >= 400, 'Redis 事务 begin 返回错误（不支持事务）', tx.data)

    await api('POST', '/session/close', { consoleId })
  } finally {
    await execSql(connId, consoleId, 'DEL smoke:string smoke:counter smoke:hash smoke:list smoke:zset smoke:blocked').catch(() => {})
    await safeDelete(`/connections/${connId}`)
  }
}

// ---------------------------------------------------------------------------
// 目标配置
// ---------------------------------------------------------------------------
const targets = {
  postgres: () => runSqlTarget({
    label: 'PostgreSQL 16', type: 'postgresql',
    host: process.env.SMOKE_PG_HOST ?? '127.0.0.1',
    port: Number(process.env.SMOKE_PG_PORT ?? 55432),
    user: process.env.SMOKE_PG_USER ?? 'smoke',
    pass: process.env.SMOKE_PG_PASS ?? 'smoke_pass',
    db: process.env.SMOKE_PG_DB ?? 'smoke_db',
    schema: 'public', table: 'smoke_t1',
    firstMetaKind: 'schema', firstMetaName: 'public',
    ddlLabel: 'PostgreSQL', pgFamily: true, quote: 'ansi',
  }),
  mysql: () => runSqlTarget({
    label: 'MySQL 8.4', type: 'mysql',
    host: process.env.SMOKE_MYSQL_HOST ?? '127.0.0.1',
    port: Number(process.env.SMOKE_MYSQL_PORT ?? 53306),
    user: process.env.SMOKE_MYSQL_USER ?? 'root',
    pass: process.env.SMOKE_MYSQL_PASS ?? 'smoke_pass',
    db: process.env.SMOKE_MYSQL_DB ?? 'smoke_db',
    schema: process.env.SMOKE_MYSQL_DB ?? 'smoke_db', table: 'smoke_mysql',
    firstMetaKind: 'database', firstMetaName: process.env.SMOKE_MYSQL_DB ?? 'smoke_db',
    ddlLabel: 'MySQL', pgFamily: false, quote: 'mysql',
    extraConn: { allowPublicKeyRetrieval: true },
  }),
  redis: () => runRedis({
    host: process.env.SMOKE_REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.SMOKE_REDIS_PORT ?? 56379),
    pass: process.env.SMOKE_REDIS_PASS ?? 'smoke_redis_pass',
  }),
  opengauss: () => runSqlTarget({
    label: 'openGauss 5.0', type: 'opengauss',
    host: process.env.SMOKE_OG_HOST ?? '127.0.0.1',
    port: Number(process.env.SMOKE_OG_PORT ?? 55433),
    user: process.env.SMOKE_OG_USER ?? 'gaussdb',
    pass: process.env.SMOKE_OG_PASS ?? 'Smoke@Passw0rd1',
    db: process.env.SMOKE_OG_DB ?? 'postgres',
    schema: 'public', table: 'smoke_og',
    firstMetaKind: 'schema', firstMetaName: 'public',
    ddlLabel: 'openGauss', pgFamily: true, quote: 'ansi',
  }),
  tidb: () => runSqlTarget({
    label: 'TiDB 7.5', type: 'tidb',
    host: process.env.SMOKE_TIDB_HOST ?? '127.0.0.1',
    port: Number(process.env.SMOKE_TIDB_PORT ?? 14000),
    user: process.env.SMOKE_TIDB_USER ?? 'root',
    pass: process.env.SMOKE_TIDB_PASS ?? '',
    db: process.env.SMOKE_TIDB_DB ?? 'smoke_db',
    schema: process.env.SMOKE_TIDB_DB ?? 'smoke_db', table: 'smoke_tidb',
    firstMetaKind: 'database', firstMetaName: process.env.SMOKE_TIDB_DB ?? 'smoke_db',
    ddlLabel: 'TiDB', pgFamily: false, quote: 'mysql',
  }),
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(targets)
for (const name of names) {
  if (!targets[name]) {
    console.log(`未知 target: ${name}（可选：${Object.keys(targets).join(', ')}）`)
    process.exitCode = 2
    continue
  }
  try {
    await targets[name]()
  } catch (err) {
    failed++
    failures.push(`${name}: ${err.message}`)
    console.log(`  FAIL  [${name}] 未捕获错误: ${err.message}`)
  }
}

console.log(`\n总计：${passed} 通过，${failed} 失败`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log(` - ${f}`)
  process.exitCode = 1
}
