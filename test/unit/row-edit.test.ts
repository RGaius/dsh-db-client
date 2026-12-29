import { describe, expect, it } from 'vitest'
import { detectEditableSelect } from '../../src/host/parser/editable.ts'
import { buildRowMutation } from '../../src/host/parser/row-mutation.ts'
import { collectMutations, effectiveCell, emptyGridEdit, pendingCount, rowKeyValues } from '../../src/client/grid-edit.ts'

const columns: Array<[string, string]> = [['id', 'int4'], ['name', 'varchar']]
const rows = [[1, 'alice'], [2, 'bob']]

describe('detectEditableSelect', () => {
  it('识别单表简单 SELECT 并解析 schema / 表', () => {
    expect(detectEditableSelect('SELECT * FROM public.users', 'public'))
      .toEqual({ schema: 'public', table: 'users' })
    expect(detectEditableSelect('SELECT id, name FROM "order_db"."orders" WHERE id > 1 ORDER BY id LIMIT 10', 'public'))
      .toEqual({ schema: 'order_db', table: 'orders' })
    expect(detectEditableSelect('SELECT u.* FROM orders u', 'order_db'))
      .toEqual({ schema: 'order_db', table: 'orders' })
    expect(detectEditableSelect('SELECT 订单.* FROM 订单', '业务库'))
      .toEqual({ schema: '业务库', table: '订单' })
    expect(detectEditableSelect('SELECT "编号", "名称" FROM "业务库"."订单表"', 'public'))
      .toEqual({ schema: '业务库', table: '订单表' })
  })

  it('拒绝 JOIN / 聚合 / 子查询 / 别名列等无法一一映射的查询', () => {
    for (const sql of [
      'SELECT a.id FROM orders a JOIN users b ON a.id = b.id',
      'SELECT COUNT(*) FROM orders',
      'SELECT id AS uid FROM orders',
      'SELECT DISTINCT name FROM orders',
      'SELECT * FROM (SELECT * FROM orders) t',
      'SELECT a.id, b.id FROM orders a, users b',
      'SELECT id + 1 FROM orders',
    ]) expect(detectEditableSelect(sql, 'public')).toBeUndefined()
  })
})

describe('buildRowMutation', () => {
  const base = {
    schema: 'public', table: 'users',
    allowedColumns: ['id', 'name', 'age'],
    primaryKeys: ['id'],
  }

  it('PostgreSQL 使用 $n 占位符与双引号标识符', () => {
    expect(buildRowMutation({ ...base, dialect: 'PostgreSQL', action: 'insert', values: { name: 'cat' } }))
      .toEqual({ sql: 'INSERT INTO "public"."users" ("name") VALUES ($1)', params: ['cat'] })
    expect(buildRowMutation({ ...base, dialect: 'PostgreSQL', action: 'update', values: { name: 'dog' }, keyValues: { id: 3 } }))
      .toEqual({ sql: 'UPDATE "public"."users" SET "name" = $1 WHERE "id" = $2', params: ['dog', 3] })
    expect(buildRowMutation({ ...base, dialect: 'PostgreSQL', action: 'delete', keyValues: { id: 3 } }))
      .toEqual({ sql: 'DELETE FROM "public"."users" WHERE "id" = $1', params: [3] })
  })

  it('MySQL 使用 ? 占位符与反引号标识符', () => {
    expect(buildRowMutation({ ...base, dialect: 'MySQL', action: 'update', values: { age: 18 }, keyValues: { id: 1 } }))
      .toEqual({ sql: 'UPDATE `public`.`users` SET `age` = ? WHERE `id` = ?', params: [18, 1] })
  })

  it('拒绝非法标识符、未知列与缺失主键', () => {
    expect(() => buildRowMutation({ ...base, dialect: 'MySQL', action: 'insert', values: { 'x; DROP': 1 } })).toThrow(/未知列/)
    expect(() => buildRowMutation({ ...base, schema: 'a.b', dialect: 'MySQL', action: 'delete', keyValues: { id: 1 } })).toThrow(/非法/)
    expect(() => buildRowMutation({ ...base, dialect: 'MySQL', action: 'update', values: { name: 'x' } })).toThrow(/缺少主键值/)
  })

  it('支持中文等 Unicode 表名与列名，同时保持引号转义安全', () => {
    const spec = {
      dialect: 'MySQL',
      schema: '业务库',
      table: '订单表',
      allowedColumns: ['编号', '客户名称'],
      primaryKeys: ['编号'],
    }
    expect(buildRowMutation({
      ...spec, action: 'update', values: { 客户名称: '张三' }, keyValues: { 编号: 1 },
    })).toEqual({
      sql: 'UPDATE `业务库`.`订单表` SET `客户名称` = ? WHERE `编号` = ?',
      params: ['张三', 1],
    })
    expect(buildRowMutation({
      ...spec, dialect: 'PostgreSQL', action: 'insert', values: { 客户名称: '李四' },
    })).toEqual({
      sql: 'INSERT INTO "业务库"."订单表" ("客户名称") VALUES ($1)',
      params: ['李四'],
    })
    expect(() => buildRowMutation({ ...spec, action: 'delete', keyValues: { 编号: 1 }, table: 'a`; DROP TABLE x' }))
      .toThrow(/非法/)
  })
})

describe('grid edit state', () => {
  it('按 delete → update → insert 生成写入计划', () => {
    const edit = emptyGridEdit('c:t1:0:sql')
    edit.edits.set('1:1', 'bob2')
    edit.deleted.set(0, rowKeyValues(rows[0], columns, ['id']))
    edit.inserts.push({ id: null, name: 'carol' })
    expect(pendingCount(edit)).toBe(3)
    expect(collectMutations(edit, rows, columns, ['id'])).toEqual([
      { action: 'delete', keyValues: { id: 1 } },
      { action: 'update', keyValues: { id: 2 }, values: { name: 'bob2' } },
      { action: 'insert', values: { id: null, name: 'carol' } },
    ])
  })

  it('新增行空字符串按 NULL 绑定，并保留每格格式选择', () => {
    const edit = emptyGridEdit('c:t1:0:sql')
    edit.cellFormats.set('0:1', 'epoch-s')
    edit.inserts.push({ id: null, created_at: '', name: 'carol' })
    expect(edit.cellFormats.get('0:1')).toBe('epoch-s')
    expect(collectMutations(edit, rows, columns, ['id'])).toEqual([
      { action: 'insert', values: { id: null, created_at: null, name: 'carol' } },
    ])
  })

  it('读取单元格时优先使用本地未保存修改', () => {
    const edit = emptyGridEdit('c:t1:0:sql')
    edit.edits.set('0:1', 'changed')
    expect(effectiveCell(rows[0], 0, 1, edit.edits)).toBe('changed')
    expect(effectiveCell(rows[0], 0, 0, edit.edits)).toBe(1)
  })
})
