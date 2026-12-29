import { describe, expect, it } from 'vitest'
import { splitStatements } from '../../src/host/parser/splitter.ts'
import { assessRisk } from '../../src/host/parser/risk.ts'
import { isReadOnlyStatement } from '../../src/host/parser/read-only.ts'
import { buildRowMutation } from '../../src/host/parser/row-mutation.ts'
import { applyRowLimit } from '../../src/host/drivers/limit.ts'
import { normalizeColumnType } from '../../src/host/drivers/coltype.ts'
import { expandCursorPredicate, cellValue, errorOf, ORACLE_SYSTEM_SCHEMAS } from '../../src/host/drivers/util.ts'
import { createDefaultRegistry } from '../../src/host/drivers/index.ts'
import { buildOracleConnectString } from '../../src/host/drivers/oracle.ts'
import { buildDb2ConnString } from '../../src/host/drivers/db2.ts'
import { buildDamengConnectString, DAMENG_SYSTEM_SCHEMAS } from '../../src/host/drivers/dameng.ts'
import { localizeLiteral } from '../../src/shared/i18n.ts'
import type { DataSourceConfig } from '../../src/shared/types.ts'

describe('dialect-aware statement splitting', () => {
  it('splits SQL Server batches on standalone GO lines', () => {
    const out = splitStatements('SELECT 1\nGO\nSELECT 2\nGO 2\nSELECT 3', 'SQL Server')
    expect(out.map(s => s.text)).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3'])
  })

  it('keeps SQL Server bracketed identifiers and nested block comments intact', () => {
    const sql = 'SELECT [dbo].[order]]items] FROM [a;b] /* outer /* inner; */ still */; SELECT 2'
    const out = splitStatements(sql, 'SQL Server')
    expect(out.map(s => s.text)).toEqual([
      'SELECT [dbo].[order]]items] FROM [a;b]',
      'SELECT 2',
    ])
  })

  it('does not split Oracle PL/SQL blocks on internal semicolons and terminates them with /', () => {
    const sql = `BEGIN
  INSERT INTO t VALUES (1);
  COMMIT;
END;
/
SELECT 1 FROM DUAL;`
    const out = splitStatements(sql, 'Oracle')
    expect(out.map(s => s.text)).toEqual([
      'BEGIN\n  INSERT INTO t VALUES (1);\n  COMMIT;\nEND;',
      'SELECT 1 FROM DUAL',
    ])
  })

  it('treats Dameng PL/SQL blocks like Oracle and splits normal statements', () => {
    const sql = `BEGIN
  UPDATE t SET a = 1;
  COMMIT;
END;
/
SELECT 1 FROM dual;`
    const out = splitStatements(sql, 'Dameng')
    expect(out.map(s => s.text)).toEqual([
      'BEGIN\n  UPDATE t SET a = 1;\n  COMMIT;\nEND;',
      'SELECT 1 FROM dual',
    ])
  })

  it('handles PostgreSQL dollar quotes for Kingbase / openGauss', () => {
    const out = splitStatements('SELECT $$a;b$$ AS s; SELECT 2', 'Kingbase')
    expect(out.map(s => s.text)).toEqual(['SELECT $$a;b$$ AS s', 'SELECT 2'])
    expect(splitStatements('SELECT $fn$a;b$fn$; SELECT 2', 'openGauss').map(s => s.text))
      .toEqual(['SELECT $fn$a;b$fn$', 'SELECT 2'])
  })

  it('keeps Kingbase / openGauss Oracle-compatible anonymous blocks intact', () => {
    const block = `BEGIN
  UPDATE t SET a = 1;
  COMMIT;
END;
SELECT 1;`
    expect(splitStatements(block, 'Kingbase').map(s => s.text)).toEqual([
      'BEGIN\n  UPDATE t SET a = 1;\n  COMMIT;\nEND;',
      'SELECT 1',
    ])
    expect(splitStatements(block, 'openGauss').map(s => s.text)).toEqual([
      'BEGIN\n  UPDATE t SET a = 1;\n  COMMIT;\nEND;',
      'SELECT 1',
    ])
    // 普通事务语句与 DECLARE CURSOR 仍按分号切分
    expect(splitStatements('BEGIN; SELECT 1; COMMIT;', 'Kingbase').map(s => s.text))
      .toEqual(['BEGIN', 'SELECT 1', 'COMMIT'])
    expect(splitStatements('DECLARE c CURSOR FOR SELECT 1; SELECT 2', 'openGauss').map(s => s.text))
      .toEqual(['DECLARE c CURSOR FOR SELECT 1', 'SELECT 2'])
  })

  it('handles Oracle CREATE PROCEDURE blocks and q-quoted literals', () => {
    const sql = `CREATE OR REPLACE PROCEDURE p IS
BEGIN
  NULL;
END;
/
SELECT q'[a;b]' AS s FROM dual;`
    const out = splitStatements(sql, 'Oracle')
    expect(out.map(s => s.text)).toEqual([
      'CREATE OR REPLACE PROCEDURE p IS\nBEGIN\n  NULL;\nEND;',
      "SELECT q'[a;b]' AS s FROM dual",
    ])
  })
})

describe('dialect-aware row limits', () => {
  it('Oracle appends FETCH FIRST and leaves existing limits untouched', () => {
    expect(applyRowLimit('SELECT * FROM employees', 500, 'Oracle'))
      .toBe('SELECT * FROM employees FETCH FIRST 501 ROWS ONLY')
    expect(applyRowLimit('SELECT * FROM employees FETCH FIRST 10 ROWS ONLY', 500, 'Oracle'))
      .toBe('SELECT * FROM employees FETCH FIRST 10 ROWS ONLY')
    expect(applyRowLimit('DELETE FROM employees', 500, 'Oracle')).toBe('DELETE FROM employees')
  })

  it('SQL Server injects TOP after SELECT [DISTINCT|ALL] and skips INTO / OFFSET / existing TOP', () => {
    expect(applyRowLimit('SELECT * FROM [dbo].[t]', 500, 'SQL Server'))
      .toBe('SELECT TOP (501) * FROM [dbo].[t]')
    expect(applyRowLimit('SELECT DISTINCT name FROM t', 100, 'SQL Server'))
      .toBe('SELECT DISTINCT TOP (101) name FROM t')
    expect(applyRowLimit('SELECT TOP (10) * FROM t', 100, 'SQL Server')).toBe('SELECT TOP (10) * FROM t')
    expect(applyRowLimit('SELECT * INTO copy FROM t', 100, 'SQL Server')).toBe('SELECT * INTO copy FROM t')
    expect(applyRowLimit('SELECT * FROM t ORDER BY id OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY', 100, 'SQL Server'))
      .toBe('SELECT * FROM t ORDER BY id OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY')
    expect(applyRowLimit('SELECT name FROM (SELECT * FROM t) x', 100, 'SQL Server'))
      .toBe('SELECT TOP (101) name FROM (SELECT * FROM t) x')
  })

  it('DB2 inserts FETCH FIRST before isolation / lock / optimize clauses', () => {
    expect(applyRowLimit('SELECT * FROM t', 100, 'DB2'))
      .toBe('SELECT * FROM t FETCH FIRST 101 ROWS ONLY')
    expect(applyRowLimit('SELECT * FROM t WITH UR', 100, 'DB2'))
      .toBe('SELECT * FROM t FETCH FIRST 101 ROWS ONLY WITH UR')
    expect(applyRowLimit('SELECT * FROM t FOR UPDATE WITH RS', 100, 'DB2'))
      .toBe('SELECT * FROM t FETCH FIRST 101 ROWS ONLY FOR UPDATE WITH RS')
    expect(applyRowLimit('SELECT * FROM t OPTIMIZE FOR 10 ROWS', 100, 'DB2'))
      .toBe('SELECT * FROM t FETCH FIRST 101 ROWS ONLY OPTIMIZE FOR 10 ROWS')
  })

  it('OceanBase uses LIMIT like MySQL', () => {
    expect(applyRowLimit('SELECT * FROM t', 100, 'OceanBase')).toBe('SELECT * FROM t LIMIT 101')
  })

  it('Dameng appends FETCH FIRST and leaves FOR UPDATE / existing limits untouched', () => {
    expect(applyRowLimit('SELECT * FROM t', 100, 'Dameng'))
      .toBe('SELECT * FROM t FETCH FIRST 101 ROWS ONLY')
    expect(applyRowLimit('SELECT * FROM t FOR UPDATE', 100, 'Dameng'))
      .toBe('SELECT * FROM t FOR UPDATE')
    expect(applyRowLimit('UPDATE t SET a = 1', 100, 'Dameng')).toBe('UPDATE t SET a = 1')
  })

  it('MySQL-compatible domestic drivers use LIMIT; Kingbase / openGauss behave like PostgreSQL', () => {
    expect(applyRowLimit('SELECT * FROM t', 100, 'TiDB')).toBe('SELECT * FROM t LIMIT 101')
    expect(applyRowLimit('SELECT * FROM t', 100, 'PolarDB')).toBe('SELECT * FROM t LIMIT 101')
    expect(applyRowLimit('SELECT * FROM t', 100, 'TDSQL')).toBe('SELECT * FROM t LIMIT 101')
    expect(applyRowLimit('SELECT * FROM t', 100, 'Kingbase')).toBe('SELECT * FROM t LIMIT 101')
    expect(applyRowLimit('SELECT * FROM t', 100, 'openGauss')).toBe('SELECT * FROM t LIMIT 101')
  })
})

describe('dialect-specific risk and read-only guards', () => {
  it('Oracle PL/SQL blocks are high risk and never read-only', () => {
    expect(assessRisk('BEGIN DELETE FROM t; END;', 'Oracle').level).toBe('high')
    expect(assessRisk('DECLARE x NUMBER; BEGIN NULL; END;', 'Oracle').level).toBe('high')
    expect(isReadOnlyStatement('BEGIN DELETE FROM t; END;', 'Oracle')).toBe(false)
    expect(isReadOnlyStatement('SELECT * FROM dual', 'Oracle')).toBe(true)
    expect(isReadOnlyStatement("SELECT q'[x; DROP TABLE t]' FROM dual", 'Oracle')).toBe(true)
    expect(assessRisk("SELECT q'[x; DROP TABLE t]' FROM dual", 'Oracle').level).toBe('low')
    expect(assessRisk('EXPLAIN PLAN FOR SELECT * FROM t', 'Oracle').level).toBe('low')
  })

  it('SQL Server SELECT INTO and EXEC are writes', () => {
    expect(assessRisk('SELECT * INTO copy FROM t', 'SQL Server')).toMatchObject({ level: 'high' })
    expect(isReadOnlyStatement('SELECT * INTO copy FROM t', 'SQL Server')).toBe(false)
    expect(assessRisk('EXEC sp_who2', 'SQL Server')).toMatchObject({ level: 'high' })
    expect(isReadOnlyStatement('EXEC sp_who2', 'SQL Server')).toBe(false)
    expect(assessRisk('SELECT TOP (10) * FROM t', 'SQL Server').level).toBe('low')
    expect(isReadOnlyStatement('SELECT TOP (10) * FROM t', 'SQL Server')).toBe(true)
  })

  it('Dameng PL/SQL blocks are high risk and never read-only', () => {
    expect(assessRisk('BEGIN DELETE FROM t; END;', 'Dameng').level).toBe('high')
    expect(assessRisk('DECLARE x NUMBER; BEGIN NULL; END;', 'Dameng').level).toBe('high')
    expect(isReadOnlyStatement('BEGIN DELETE FROM t; END;', 'Dameng')).toBe(false)
    expect(isReadOnlyStatement('SELECT * FROM dual', 'Dameng')).toBe(true)
    expect(assessRisk('EXPLAIN PLAN FOR SELECT * FROM t', 'Dameng').level).toBe('low')
  })

  it('Kingbase / openGauss keep PostgreSQL URL/INTO read-only semantics', () => {
    expect(assessRisk('SELECT * INTO copy FROM t', 'Kingbase').level).toBe('high')
    expect(isReadOnlyStatement('SELECT * INTO copy FROM t', 'openGauss')).toBe(false)
    expect(assessRisk('DROP TABLE t', 'Kingbase').level).toBe('high')
    expect(isReadOnlyStatement('SELECT * FROM t', 'Kingbase')).toBe(true)
  })

  it('DO blocks, CALL and Kingbase anonymous blocks require confirmation and are not read-only', () => {
    expect(assessRisk('DO $$ BEGIN DELETE FROM t; END $$', 'openGauss').level).toBe('high')
    expect(assessRisk('CALL purge_orders()', 'Kingbase').level).toBe('high')
    expect(isReadOnlyStatement('CALL purge_orders()', 'openGauss')).toBe(false)
    expect(assessRisk('BEGIN DELETE FROM t; END;', 'Kingbase').level).toBe('high')
    expect(assessRisk('DECLARE x NUMBER; BEGIN NULL; END;', 'openGauss').level).toBe('high')
    expect(isReadOnlyStatement('BEGIN DELETE FROM t; END;', 'openGauss')).toBe(false)
    // 普通事务语句仍按低危处理
    expect(assessRisk('BEGIN', 'PostgreSQL').level).toBe('low')
  })

  it('DB2 EXPORT / IMPORT / LOAD are high risk and not read-only', () => {
    expect(assessRisk('EXPORT TO /tmp/x OF DEL SELECT * FROM t', 'DB2').level).toBe('high')
    expect(assessRisk('IMPORT FROM /tmp/x OF DEL INSERT INTO t', 'DB2').level).toBe('high')
    expect(isReadOnlyStatement('LOAD FROM /tmp/x OF DEL INSERT INTO t', 'DB2')).toBe(false)
    expect(isReadOnlyStatement('SELECT * FROM t WITH UR', 'DB2')).toBe(true)
  })
})

describe('dialect-specific row mutations', () => {
  const base = {
    schema: 'public', table: 'users',
    allowedColumns: ['id', 'name'],
    primaryKeys: ['id'],
  }

  it('Oracle uses double quotes and :pN named binds', () => {
    expect(buildRowMutation({ ...base, dialect: 'Oracle', action: 'update', values: { name: 'dog' }, keyValues: { id: 3 } }))
      .toEqual({ sql: 'UPDATE "public"."users" SET "name" = :p1 WHERE "id" = :p2', params: ['dog', 3] })
    expect(buildRowMutation({ ...base, dialect: 'Oracle', action: 'insert', values: { name: 'cat' } }))
      .toEqual({ sql: 'INSERT INTO "public"."users" ("name") VALUES (:p1)', params: ['cat'] })
  })

  it('SQL Server uses [brackets] and @pN binds', () => {
    expect(buildRowMutation({ ...base, dialect: 'SQL Server', action: 'delete', keyValues: { id: 3 } }))
      .toEqual({ sql: 'DELETE FROM [public].[users] WHERE [id] = @p1', params: [3] })
  })

  it('Dameng uses double quotes and ? binds', () => {
    expect(buildRowMutation({ ...base, dialect: 'Dameng', action: 'update', values: { name: 'dog' }, keyValues: { id: 3 } }))
      .toEqual({ sql: 'UPDATE "public"."users" SET "name" = ? WHERE "id" = ?', params: ['dog', 3] })
    expect(buildRowMutation({ ...base, dialect: 'Dameng', action: 'insert', values: { name: 'cat' } }))
      .toEqual({ sql: 'INSERT INTO "public"."users" ("name") VALUES (?)', params: ['cat'] })
  })

  it('MySQL-compatible domestic drivers use backticks and ? binds', () => {
    for (const dialect of ['TiDB', 'PolarDB', 'TDSQL']) {
      expect(buildRowMutation({ ...base, dialect, action: 'delete', keyValues: { id: 3 } }))
        .toEqual({ sql: 'DELETE FROM `public`.`users` WHERE `id` = ?', params: [3] })
    }
  })

  it('Kingbase / openGauss use double quotes and $n binds', () => {
    for (const dialect of ['Kingbase', 'openGauss']) {
      expect(buildRowMutation({ ...base, dialect, action: 'update', values: { name: 'dog' }, keyValues: { id: 3 } }))
        .toEqual({ sql: 'UPDATE "public"."users" SET "name" = $1 WHERE "id" = $2', params: ['dog', 3] })
    }
  })

  it('DB2 uses double quotes and ? binds, OceanBase follows MySQL backticks', () => {
    expect(buildRowMutation({ ...base, dialect: 'DB2', action: 'update', values: { name: 'dog' }, keyValues: { id: 3 } }))
      .toEqual({ sql: 'UPDATE "public"."users" SET "name" = ? WHERE "id" = ?', params: ['dog', 3] })
    expect(buildRowMutation({ ...base, dialect: 'OceanBase', action: 'delete', keyValues: { id: 3 } }))
      .toEqual({ sql: 'DELETE FROM `public`.`users` WHERE `id` = ?', params: [3] })
  })
})

describe('column type normalization for new dialects', () => {
  it('maps Oracle DB_TYPE_* codes and type names', () => {
    expect(normalizeColumnType(2001, 'Oracle')).toBe('varchar2')
    expect(normalizeColumnType(2010, 'Oracle')).toBe('number')
    expect(normalizeColumnType(2012, 'Oracle')).toBe('timestamp')
    expect(normalizeColumnType(2017, 'Oracle')).toBe('clob')
    expect(normalizeColumnType(2022, 'Oracle')).toBe('boolean')
    expect(normalizeColumnType(2027, 'Oracle')).toBe('json')
    expect(normalizeColumnType('VARCHAR2(50)', 'Oracle')).toBe('varchar2')
    expect(normalizeColumnType('TIMESTAMP(6) WITH TIME ZONE', 'Oracle')).toBe('timestamptz')
  })

  it('maps Dameng DBType codes and type names', () => {
    expect(normalizeColumnType(0, 'Dameng')).toBe('char')
    expect(normalizeColumnType(1, 'Dameng')).toBe('varchar2')
    expect(normalizeColumnType(7, 'Dameng')).toBe('int')
    expect(normalizeColumnType(9, 'Dameng')).toBe('decimal')
    expect(normalizeColumnType(13, 'Dameng')).toBe('boolean')
    expect(normalizeColumnType(19, 'Dameng')).toBe('clob')
    expect(normalizeColumnType(26, 'Dameng')).toBe('datetime')
    expect(normalizeColumnType('VARCHAR2(200)', 'Dameng')).toBe('varchar2')
    expect(normalizeColumnType('NUMBER(10,2)', 'Dameng')).toBe('number')
    expect(normalizeColumnType('TIMESTAMP(6) WITH TIME ZONE', 'Dameng')).toBe('timestamptz')
  })

  it('maps SQL Server aliases and DB2 ODBC codes', () => {
    expect(normalizeColumnType('uniqueidentifier', 'SQL Server')).toBe('uuid')
    expect(normalizeColumnType('bit', 'SQL Server')).toBe('boolean')
    expect(normalizeColumnType('nvarchar(100)', 'SQL Server')).toBe('nvarchar')
    expect(normalizeColumnType('datetime2', 'SQL Server')).toBe('datetime')
    expect(normalizeColumnType('image', 'SQL Server')).toBe('binary')
    expect(normalizeColumnType(9, 'DB2')).toBe('date')
    expect(normalizeColumnType(11, 'DB2')).toBe('timestamp')
    expect(normalizeColumnType(-5, 'DB2')).toBe('bigint')
    expect(normalizeColumnType('DECIMAL(10,2)', 'DB2')).toBe('decimal')
  })
})

describe('shared driver utilities and registry', () => {
  it('builds Oracle EasyConnect / SID / TCPS connect strings', () => {
    expect(buildOracleConnectString('db.local', 1521, 'ORCLPDB1', 'serviceName'))
      .toBe('db.local:1521/ORCLPDB1')
    expect(buildOracleConnectString('db.local', 2484, 'ORCLPDB1', 'serviceName', true))
      .toBe('tcps://db.local:2484/ORCLPDB1')
    expect(buildOracleConnectString('db.local', 1521, 'ORCL', 'sid'))
      .toBe('(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.local)(PORT=1521))(CONNECT_DATA=(SID=ORCL)))')
  })

  it('builds DB2 connection strings and requires a database', () => {
    const config: DataSourceConfig = {
      id: 'ds-1', name: 'db2', type: 'db2', host: 'db2.local', port: 50000,
      database: 'SAMPLE', username: 'db2inst1', groupId: 'g', createdAt: 0, updatedAt: 0,
    } as DataSourceConfig
    expect(buildDb2ConnString(config, 'secret'))
      .toBe('DATABASE=SAMPLE;HOSTNAME=db2.local;PORT=50000;PROTOCOL=TCPIP;UID=db2inst1;PWD=secret;')
    expect(buildDb2ConnString({ ...config, options: { ssl: true } }, 'secret')).toContain('SECURITY=SSL')
    expect(() => buildDb2ConnString({ ...config, database: '' }, 'secret')).toThrow(/数据库名/)
  })

  it('builds Dameng connection strings and hides system schemas', () => {
    expect(buildDamengConnectString('dm.local', 5236)).toBe('dm.local:5236')
    expect(DAMENG_SYSTEM_SCHEMAS).toContain('SYS')
    expect(DAMENG_SYSTEM_SCHEMAS).not.toContain('SYSDBA')
  })

  it('expands composite-key cursor predicates and normalizes driver cells/errors', () => {
    expect(expandCursorPredicate(['a', 'b'], n => `"${n}"`, v => `:${String(v)}`, [1, 2]))
      .toBe('(("a" > :1) OR ("a" = :1 AND "b" > :2))')
    // Values are emitted by the caller's binder; here we just verify the bind callback is invoked.
    const seen: unknown[] = []
    expandCursorPredicate(['a', 'b'], n => n, v => { seen.push(v); return '?' }, [10, 20])
    expect(seen).toEqual([10, 10, 20])
    expect(cellValue(10n)).toBe('10')
    expect(cellValue(Buffer.from('ab'))).toBe('0x6162')
    expect(errorOf({ errorNum: 904, message: 'invalid identifier', sqlState: '42000' }))
      .toEqual({ code: '904', message: 'invalid identifier', sqlState: '42000' })
    expect(ORACLE_SYSTEM_SCHEMAS).toContain('SYS')
  })

  it('registers all built-in drivers with expected dialects and metadata', () => {
    const registry = createDefaultRegistry()
    const types = registry.list().map(d => d.type)
    expect(types).toEqual(['mysql', 'postgresql', 'oceanbase', 'oracle', 'sqlserver', 'db2', 'dameng', 'kingbase', 'opengauss', 'tidb', 'polardb', 'tdsql', 'redis'])

    const oceanbase = registry.require('oceanbase')
    expect(oceanbase.defaultPort).toBe(2881)
    expect(oceanbase.resolveDialect?.({ options: { oceanbaseMode: 'oracle' } } as unknown as DataSourceConfig)).toBe('Oracle')
    expect(oceanbase.resolveDialect?.({ options: { oceanbaseMode: 'mysql' } } as unknown as DataSourceConfig)).toBe('OceanBase')

    const oracle = registry.require('oracle')
    expect(oracle.dialect).toBe('Oracle')
    expect(oracle.defaultPort).toBe(1521)
    expect(oracle.capabilities).toMatchObject({ sql: true, transaction: true, schemaLevel: true, cancel: true })
    expect(oracle.fields.find(f => f.key === 'database')?.required).toBe(true)

    const sqlserver = registry.require('sqlserver')
    expect(sqlserver.dialect).toBe('SQL Server')
    expect(sqlserver.fields.find(f => f.key === 'encrypt')?.default).toBe(true)
    expect(sqlserver.fields.find(f => f.key === 'trustServerCertificate')?.when).toBeTypeOf('function')

    const db2 = registry.require('db2')
    expect(db2.dialect).toBe('DB2')
    expect(db2.capabilities.cancel).toBe(false)
    expect(db2.fields.find(f => f.key === 'database')?.required).toBe(true)

    const dameng = registry.require('dameng')
    expect(dameng.dialect).toBe('Dameng')
    expect(dameng.defaultPort).toBe(5236)
    expect(dameng.capabilities).toMatchObject({ sql: true, transaction: true, schemaLevel: true, cancel: false })
    expect(dameng.fields.find(f => f.key === 'username')?.default).toBe('SYSDBA')

    const kingbase = registry.require('kingbase')
    expect(kingbase.dialect).toBe('Kingbase')
    expect(kingbase.defaultPort).toBe(54321)
    expect(kingbase.fields.find(f => f.key === 'username')?.default).toBe('system')
    expect(kingbase.fields.find(f => f.key === 'database')?.default).toBe('test')

    const opengauss = registry.require('opengauss')
    expect(opengauss.dialect).toBe('openGauss')
    expect(opengauss.defaultPort).toBe(5432)
    expect(opengauss.fields.find(f => f.key === 'username')?.default).toBe('omm')

    const tidb = registry.require('tidb')
    expect(tidb.dialect).toBe('TiDB')
    expect(tidb.defaultPort).toBe(4000)
    expect(tidb.fields.find(f => f.key === 'port')?.default).toBe(4000)

    const polardb = registry.require('polardb')
    expect(polardb.dialect).toBe('PolarDB')
    expect(polardb.defaultPort).toBe(3306)

    const tdsql = registry.require('tdsql')
    expect(tdsql.dialect).toBe('TDSQL')
    expect(tdsql.defaultPort).toBe(3306)
  })

  it('has English translations for every new driver label, section, note and description', () => {
    const registry = createDefaultRegistry()
    const cjk = /[\u4e00-\u9fff]/
    for (const type of ['oceanbase', 'oracle', 'sqlserver', 'db2', 'dameng', 'kingbase', 'opengauss', 'tidb', 'polardb', 'tdsql']) {
      const driver = registry.require(type)
      const desc = localizeLiteral('en', driver.description)
      expect(desc, `${type} description`).not.toBe(driver.description)
      expect(desc).not.toMatch(cjk)
      expect(localizeLiteral('en', driver.label), `${type} label`).not.toMatch(cjk)
      for (const f of driver.fields) {
        expect(localizeLiteral('en', f.label), `${type}.${f.key} label`).not.toMatch(cjk)
        expect(localizeLiteral('en', f.section), `${type}.${f.key} section`).not.toMatch(cjk)
        if (f.note) expect(localizeLiteral('en', f.note), `${type}.${f.key} note`).not.toMatch(cjk)
      }
    }
  })
})
