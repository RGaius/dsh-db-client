import { describe, expect, it } from 'vitest'
import { assessRisk } from '../../src/host/parser/risk.ts'

describe('assessRisk', () => {
  it('DROP / TRUNCATE / ALTER 判为高危', () => {
    expect(assessRisk('DROP TABLE orders').level).toBe('high')
    expect(assessRisk('TRUNCATE TABLE orders').level).toBe('high')
    expect(assessRisk('ALTER TABLE orders ADD COLUMN x int').level).toBe('high')
  })

  it('无 WHERE 的 UPDATE / DELETE 判为高危', () => {
    expect(assessRisk('UPDATE orders SET status = 1').level).toBe('high')
    expect(assessRisk('DELETE FROM orders').level).toBe('high')
  })

  it('带 WHERE 的 UPDATE 判为中危', () => {
    expect(assessRisk('UPDATE orders SET status = 1 WHERE id = 10').level).toBe('medium')
  })

  it('只读查询判为低危', () => {
    expect(assessRisk('SELECT * FROM orders LIMIT 10').level).toBe('low')
    expect(assessRisk('EXPLAIN SELECT 1').level).toBe('low')
  })

  it('CALL / DO 与 SQL Server EXEC 判为高危', () => {
    expect(assessRisk('CALL purge_orders()').level).toBe('high')
    expect(assessRisk('DO $$ BEGIN DELETE FROM orders; END $$', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('DO $$ BEGIN NULL; END $$', 'Kingbase').level).toBe('high')
    expect(assessRisk('EXEC sp_who2', 'SQL Server').level).toBe('high')
    expect(assessRisk('EXECUTE dbo.cleanup').level).toBe('medium')
  })

  it('Redis 全库清空与删除判为高危', () => {
    expect(assessRisk('FLUSHALL', 'Redis').level).toBe('high')
    expect(assessRisk('DEL user:1', 'Redis').level).toBe('high')
    expect(assessRisk('GET user:1', 'Redis').level).toBe('low')
  })
})
