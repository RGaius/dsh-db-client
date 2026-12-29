import { describe, expect, it } from 'vitest'
import { isReadOnlyStatement } from '../../src/host/parser/read-only.ts'
import { assessRisk } from '../../src/host/parser/risk.ts'
import { applyRowLimit } from '../../src/host/drivers/limit.ts'
import { ConfirmTokenService } from '../../src/host/services/confirm-token.ts'

describe('per-statement read-only guard', () => {
  it('allows pure reads and rejects writes hidden behind a read statement', () => {
    expect(isReadOnlyStatement('SELECT 1', 'MySQL')).toBe(true)
    expect(isReadOnlyStatement('WITH x AS (SELECT 1) SELECT * FROM x', 'MySQL')).toBe(true)
    expect(isReadOnlyStatement('EXPLAIN SELECT * FROM t', 'MySQL')).toBe(true)
    expect(isReadOnlyStatement('SELECT 1; DROP TABLE t', 'MySQL')).toBe(true) // caller splits first
    expect(isReadOnlyStatement('DROP TABLE t', 'MySQL')).toBe(false)
    expect(isReadOnlyStatement('WITH x AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT 1 FROM x)', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('SELECT * FROM t INTO OUTFILE "/tmp/a"', 'MySQL')).toBe(false)
    expect(isReadOnlyStatement('SELECT * FROM t FOR UPDATE', 'PostgreSQL')).toBe(false)
    // EXPLAIN ANALYZE actually executes inner DML; never allowed in read-only groups.
    expect(isReadOnlyStatement('EXPLAIN ANALYZE DELETE FROM orders', 'MySQL')).toBe(false)
    expect(isReadOnlyStatement('EXPLAIN (ANALYZE, BUFFERS) DELETE FROM orders', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('EXPLAIN DELETE FROM orders', 'MySQL')).toBe(false)
    expect(isReadOnlyStatement('EXPLAIN SELECT * FROM orders', 'MySQL')).toBe(true)
    // String literals must not be mistaken for SQL comments or hidden keywords.
    expect(isReadOnlyStatement("SELECT 'a -- b' INTO OUTFILE '/tmp/pwn' FROM orders", 'MySQL')).toBe(false)
    expect(isReadOnlyStatement("SELECT 'a -- b' AS note FROM orders", 'MySQL')).toBe(true)
  })

  it('classifies EXPLAIN ANALYZE, writable CTE, INTO OUTFILE and Redis EVAL by real risk', () => {
    expect(assessRisk('EXPLAIN ANALYZE DELETE FROM orders', 'MySQL').level).toBe('high')
    expect(assessRisk('EXPLAIN ANALYZE DELETE FROM orders WHERE id = 1', 'MySQL').level).toBe('medium')
    expect(assessRisk('EXPLAIN SELECT 1', 'MySQL').level).toBe('low')
    expect(assessRisk('WITH x AS (SELECT 1) DELETE FROM orders', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('SELECT * FROM orders INTO OUTFILE "/tmp/x"', 'MySQL').level).toBe('high')
    expect(assessRisk('EVAL "return 1" 0', 'Redis').level).toBe('high')
    expect(assessRisk('EVALSHA abc 0', 'Redis').level).toBe('high')
  })

  it('uses a Redis command allowlist', () => {
    expect(isReadOnlyStatement('GET user:1', 'Redis')).toBe(true)
    expect(isReadOnlyStatement('HGETALL user:1', 'Redis')).toBe(true)
    expect(isReadOnlyStatement('SET user:1 x', 'Redis')).toBe(false)
    expect(isReadOnlyStatement('FLUSHALL', 'Redis')).toBe(false)
  })
})

describe('SQL LIMIT pushdown', () => {
  it('appends maxRows+1 to unbounded SELECT/WITH queries', () => {
    expect(applyRowLimit('SELECT * FROM t', 500)).toBe('SELECT * FROM t LIMIT 501')
    expect(applyRowLimit('SELECT * FROM t;', 100)).toBe('SELECT * FROM t LIMIT 101')
    expect(applyRowLimit('SELECT * FROM t -- trailing comment', 100)).toBe('SELECT * FROM t LIMIT 101')
    expect(applyRowLimit('WITH x AS (SELECT 1) SELECT * FROM x', 500)).toBe('WITH x AS (SELECT 1) SELECT * FROM x LIMIT 501')
  })

  it('leaves explicit LIMIT / FETCH / INTO OUTFILE and non-read statements untouched', () => {
    expect(applyRowLimit('SELECT * FROM t LIMIT 10', 500)).toBe('SELECT * FROM t LIMIT 10')
    expect(applyRowLimit('SELECT * FROM t FETCH FIRST 10 ROWS ONLY', 500)).toBe('SELECT * FROM t FETCH FIRST 10 ROWS ONLY')
    expect(applyRowLimit('INSERT INTO t VALUES (1)', 500)).toBe('INSERT INTO t VALUES (1)')
    expect(applyRowLimit('SELECT * FROM t INTO OUTFILE "/tmp/a"', 500)).toBe('SELECT * FROM t INTO OUTFILE "/tmp/a"')
    expect(applyRowLimit('WITH x AS (SELECT 1) DELETE FROM t', 500)).toBe('WITH x AS (SELECT 1) DELETE FROM t')
    expect(applyRowLimit('EXPLAIN ANALYZE DELETE FROM t', 500)).toBe('EXPLAIN ANALYZE DELETE FROM t')
  })

  it('never alters SQL comments or keywords inside string literals', () => {
    const outfile = "SELECT 'a -- b' INTO OUTFILE '/tmp/pwn' FROM orders LIMIT 1"
    expect(applyRowLimit(outfile, 500)).toBe(outfile)
    expect(applyRowLimit("SELECT 'a -- b' AS note FROM orders -- trailing comment", 100))
      .toBe("SELECT 'a -- b' AS note FROM orders LIMIT 101")
    expect(applyRowLimit("SELECT '/* not a comment */' AS note FROM t;", 100))
      .toBe("SELECT '/* not a comment */' AS note FROM t LIMIT 101")
  })
})

describe('one-time confirm token', () => {
  it('binds SQL hash / connection / console and cannot be replayed', () => {
    const svc = new ConfirmTokenService(Buffer.alloc(32, 7))
    const binding = { connectionId: 'ds-1', consoleId: 'c-1', hash: 'abc' }
    const token = svc.issue(binding)
    expect(svc.consume(token, binding)).toBe(true)
    expect(svc.consume(token, binding)).toBe(false)
    expect(svc.consume(token, { ...binding, hash: 'def' })).toBe(false)
    expect(svc.consume('garbage', binding)).toBe(false)
  })

  it('rejects expired tokens', () => {
    const svc = new ConfirmTokenService(Buffer.alloc(32, 7))
    const binding = { connectionId: 'ds-1', consoleId: 'c-1', hash: 'abc' }
    const token = svc.issue(binding, -1)
    expect(svc.consume(token, binding)).toBe(false)
  })
})
