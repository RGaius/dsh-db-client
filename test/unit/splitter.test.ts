import { describe, expect, it } from 'vitest'
import { splitStatements } from '../../src/host/parser/splitter.ts'

describe('splitStatements', () => {
  it('按分号切分并忽略分号前后空白', () => {
    const out = splitStatements('SELECT 1;  SELECT 2;')
    expect(out.map(s => s.text)).toEqual(['SELECT 1', 'SELECT 2'])
  })

  it('跳过字符串与注释中的分号', () => {
    const sql = `SELECT 'a;b'; -- comment ; here\n/* block ; comment */ SELECT 2;`
    const out = splitStatements(sql)
    expect(out.map(s => s.text)).toEqual([`SELECT 'a;b'`, `SELECT 2`])
  })

  it('支持 MySQL DELIMITER', () => {
    const sql = 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;\nSELECT 2;'
    const out = splitStatements(sql)
    expect(out.map(s => s.text)).toEqual(['CREATE PROCEDURE p() BEGIN SELECT 1; END', 'SELECT 2'])
  })

  it('支持 PostgreSQL $$ 函数体', () => {
    const sql = "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql; SELECT f();"
    const out = splitStatements(sql, 'PostgreSQL')
    expect(out.map(s => s.text)).toEqual([
      'CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql',
      'SELECT f()',
    ])
  })

  it('准确记录每条语句的起止行号（含注释与跨行语句）', () => {
    const sql = '-- 注释\nSELECT 1;\nSELECT\n  2;\n\n/* 块注释 */\nSELECT 3'
    const out = splitStatements(sql)
    expect(out.map(s => [s.startLine, s.endLine])).toEqual([[2, 2], [3, 4], [7, 7]])
  })

  it('Redis 按行切分命令', () => {
    expect(splitStatements('GET user:1\n# 注释\nHGETALL user:2\n', 'Redis').map(s => s.text))
      .toEqual(['GET user:1', 'HGETALL user:2'])
  })
})
