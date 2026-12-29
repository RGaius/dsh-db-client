import { beforeAll, describe, expect, it } from 'vitest'
import { ensurePgParserReady, pgAssessRisk, pgIsReadOnly } from '../../src/host/parser/pg-ast.ts'
import { assessRisk } from '../../src/host/parser/risk.ts'
import { isReadOnlyStatement } from '../../src/host/parser/read-only.ts'
import { applyRowLimit } from '../../src/host/drivers/limit.ts'

describe('PostgreSQL AST guard (libpg-query)', () => {
  beforeAll(async () => {
    expect(await ensurePgParserReady()).toBe(true)
  })

  it('classifies read-only statements from the AST', () => {
    expect(isReadOnlyStatement('SELECT * FROM orders WHERE id = 1', 'PostgreSQL')).toBe(true)
    expect(isReadOnlyStatement("SELECT 'a -- b' AS note FROM orders", 'PostgreSQL')).toBe(true)
    expect(isReadOnlyStatement('SHOW search_path', 'PostgreSQL')).toBe(true)
    expect(isReadOnlyStatement('EXPLAIN SELECT * FROM orders', 'PostgreSQL')).toBe(true)
    expect(isReadOnlyStatement('EXPLAIN (ANALYZE false) SELECT 1', 'PostgreSQL')).toBe(true)
    // DML nested in CTE, locking reads and SELECT INTO are never read-only
    expect(isReadOnlyStatement('SELECT * FROM orders FOR UPDATE', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('SELECT * INTO new_tbl FROM orders', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('WITH x AS (SELECT 1) DELETE FROM orders', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('EXPLAIN ANALYZE DELETE FROM orders', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('EXPLAIN (ANALYZE, BUFFERS) DELETE FROM orders WHERE id = 1', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('COPY orders TO STDOUT', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('DROP TABLE orders', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('DO $$ BEGIN PERFORM 1; END $$', 'PostgreSQL')).toBe(false)
    expect(isReadOnlyStatement('CALL purge_orders()', 'PostgreSQL')).toBe(false)
  })

  it('grades risk from the AST, including EXPLAIN ANALYZE and COPY PROGRAM', () => {
    expect(assessRisk('EXPLAIN ANALYZE DELETE FROM orders', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('EXPLAIN (ANALYZE, BUFFERS) DELETE FROM orders WHERE id = 1', 'PostgreSQL').level).toBe('medium')
    expect(assessRisk('EXPLAIN SELECT * FROM orders', 'PostgreSQL').level).toBe('low')
    expect(assessRisk('DROP TABLE orders', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('DELETE FROM orders', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('DELETE FROM orders WHERE id = 1', 'PostgreSQL').level).toBe('medium')
    expect(assessRisk('WITH x AS (SELECT 1) DELETE FROM orders WHERE id = 1', 'PostgreSQL').level).toBe('medium')
    expect(assessRisk('WITH x AS (DELETE FROM orders WHERE id = 1 RETURNING *) SELECT * FROM x', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('SELECT * INTO new_tbl FROM orders', 'PostgreSQL').level).toBe('high')
    expect(assessRisk("COPY orders TO PROGRAM 'cat > /tmp/x'", 'PostgreSQL').level).toBe('high')
    expect(assessRisk('COPY orders FROM STDIN', 'PostgreSQL').level).toBe('medium')
    expect(assessRisk('BEGIN', 'PostgreSQL').level).toBe('low')
    expect(assessRisk('SELECT * FROM orders', 'PostgreSQL').level).toBe('low')
    expect(assessRisk('DO $$ BEGIN DELETE FROM orders; END $$', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('CALL purge_orders()', 'PostgreSQL').level).toBe('high')
    expect(assessRisk('EXPLAIN DO $$ BEGIN DELETE FROM orders; END $$', 'PostgreSQL').level).toBe('low')
    expect(assessRisk('EXPLAIN ANALYZE CALL purge_orders()', 'PostgreSQL').level).toBe('high')
  })

  it('falls back to the lexical guard when SQL cannot be parsed', () => {
    // Not valid SQL: parser throws, lexical layer still returns a conservative verdict.
    expect(pgAssessRisk('SELECT FROM WHERE (')).toBeUndefined()
    expect(pgIsReadOnly('SELECT FROM WHERE (')).toBeUndefined()
    expect(assessRisk('FROBNICATE TABLE orders', 'PostgreSQL').level).toBe('medium')
  })

  it('decides LIMIT pushdown from the AST for PostgreSQL', () => {
    expect(applyRowLimit('SELECT * FROM t', 500, 'PostgreSQL')).toBe('SELECT * FROM t LIMIT 501')
    expect(applyRowLimit('SELECT * FROM t -- trailing comment', 100, 'PostgreSQL')).toBe('SELECT * FROM t LIMIT 101')
    expect(applyRowLimit('SELECT * FROM t LIMIT 10', 500, 'PostgreSQL')).toBe('SELECT * FROM t LIMIT 10')
    expect(applyRowLimit('SELECT * FROM t FETCH FIRST 10 ROWS ONLY', 500, 'PostgreSQL')).toBe('SELECT * FROM t FETCH FIRST 10 ROWS ONLY')
    // LIMIT must precede OFFSET / locking clauses, so never append blindly
    expect(applyRowLimit('SELECT * FROM t OFFSET 5', 500, 'PostgreSQL')).toBe('SELECT * FROM t OFFSET 5')
    expect(applyRowLimit('SELECT * FROM t FOR UPDATE', 500, 'PostgreSQL')).toBe('SELECT * FROM t FOR UPDATE')
    expect(applyRowLimit('SELECT * INTO new_tbl FROM t', 500, 'PostgreSQL')).toBe('SELECT * INTO new_tbl FROM t')
    expect(applyRowLimit('EXPLAIN ANALYZE DELETE FROM t', 500, 'PostgreSQL')).toBe('EXPLAIN ANALYZE DELETE FROM t')
    expect(applyRowLimit('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 500, 'PostgreSQL'))
      .toBe('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x')
    expect(applyRowLimit('WITH x AS (SELECT 1) SELECT * FROM x', 500, 'PostgreSQL'))
      .toBe('WITH x AS (SELECT 1) SELECT * FROM x LIMIT 501')
  })

  it('keeps MySQL on the hand-written guard', () => {
    expect(isReadOnlyStatement("SELECT 'a -- b' INTO OUTFILE '/tmp/pwn' FROM orders LIMIT 1", 'MySQL')).toBe(false)
    expect(assessRisk('EXPLAIN ANALYZE DELETE FROM orders', 'MySQL').level).toBe('high')
    expect(assessRisk('EXPLAIN ANALYZE DELETE FROM orders WHERE id = 1', 'MySQL').level).toBe('medium')
    expect(applyRowLimit('SELECT * FROM t', 500, 'MySQL')).toBe('SELECT * FROM t LIMIT 501')
  })
})
