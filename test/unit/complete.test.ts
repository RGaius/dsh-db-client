import { describe, expect, it } from 'vitest'
import {
  buildCatalogFromNodes,
  buildCompletions,
  getWordBefore,
  type MetadataCatalog,
} from '../../src/client/complete.ts'
import type { MetadataNode } from '../../src/shared/types.ts'

const catalog: MetadataCatalog = {
  databases: ['cw_iam', 'information_schema'],
  tables: [
    {
      schema: 'cw_iam', name: 'users', type: 'table',
      columns: [{ name: 'id', type: 'integer' }, { name: 'user_name', type: 'varchar' }],
    },
    {
      schema: 'cw_iam', name: 'roles', type: 'table',
      columns: [{ name: 'id', type: 'integer' }, { name: 'role_code', type: 'varchar' }],
    },
    { schema: 'other_db', name: 'audit_log', type: 'table', columns: [] },
  ],
  keys: ['config:app', 'session:1'],
}

describe('getWordBefore', () => {
  it('resolves a plain identifier prefix', () => {
    expect(getWordBefore('SELECT * FROM us', 16)).toEqual({ start: 14, prefix: 'us', qualifier: '' })
  })

  it('resolves a qualified identifier', () => {
    expect(getWordBefore('SELECT u.user_', 14)).toEqual({ start: 9, prefix: 'user_', qualifier: 'u' })
  })

  it('returns empty prefix after a dot', () => {
    expect(getWordBefore('SELECT u.', 9)).toEqual({ start: 9, prefix: '', qualifier: 'u' })
  })
})

describe('buildCatalogFromNodes', () => {
  it('builds databases, tables and columns from cached tree nodes', () => {
    const cache = new Map<string, MetadataNode[]>([
      ['ds:c1', [{ name: 'cw_iam', kind: 'schema' }]],
      ['db:c1:cw_iam', [{ name: 'users', kind: 'table' }]],
      ['db:c1:cw_iam:users', [{ name: 'id', kind: 'column', type: 'integer' }]],
    ])
    const built = buildCatalogFromNodes(cache, 'c1')
    expect(built.databases).toEqual(['cw_iam'])
    expect(built.tables).toHaveLength(1)
    expect(built.tables[0].columns).toEqual([{ name: 'id', type: 'integer' }])
  })
})

describe('buildCompletions', () => {
  it('suggests keywords for short SQL prefixes', () => {
    const items = buildCompletions({ text: 'SEL', caret: 3, dialect: 'PostgreSQL', sql: true, catalog })
    expect(items.map(i => i.label)).toContain('SELECT')
  })

  it('prefers tables of the active database', () => {
    const items = buildCompletions({ text: 'SELECT * FROM us', caret: 16, dialect: 'PostgreSQL', sql: true, catalog, activeDb: 'cw_iam' })
    expect(items[0].label).toBe('users')
    expect(items[0].kind).toBe('table')
  })

  it('resolves FROM aliases to columns after a dot', () => {
    const items = buildCompletions({ text: 'SELECT u. FROM users u', caret: 9, dialect: 'PostgreSQL', sql: true, catalog, activeDb: 'cw_iam' })
    expect(items.map(i => i.label)).toEqual(expect.arrayContaining(['id', 'user_name']))
    expect(items.every(i => i.kind === 'column')).toBe(true)
  })

  it('suggests columns of tables referenced in the current SQL', () => {
    const items = buildCompletions({ text: 'SELECT user_ FROM users', caret: 12, dialect: 'PostgreSQL', sql: true, catalog, activeDb: 'cw_iam' })
    expect(items.some(i => i.label === 'user_name' && i.kind === 'column')).toBe(true)
  })

  it('uses Redis commands and cached keys when sql is false', () => {
    const items = buildCompletions({ text: 'GE', caret: 2, dialect: 'Redis', sql: false, catalog })
    expect(items.map(i => i.label)).toContain('GET')
    const keys = buildCompletions({ text: 'config:', caret: 7, dialect: 'Redis', sql: false, catalog })
    expect(keys.map(i => i.label)).toContain('config:app')
  })

  it('returns nothing when there is no identifier prefix or qualifier', () => {
    expect(buildCompletions({ text: 'SELECT ', caret: 7, dialect: 'PostgreSQL', sql: true, catalog })).toEqual([])
  })

  it('offers dialect-specific keywords for Oracle, SQL Server and DB2', () => {
    expect(buildCompletions({ text: 'SELECT * FR', caret: 10, dialect: 'Oracle', sql: true, catalog }).map(i => i.label))
      .toContain('FROM DUAL')
    expect(buildCompletions({ text: 'SELECT TO', caret: 9, dialect: 'SQL Server', sql: true, catalog }).map(i => i.label))
      .toContain('TOP')
    expect(buildCompletions({ text: 'SELECT * FROM t WI', caret: 17, dialect: 'DB2', sql: true, catalog }).map(i => i.label))
      .toContain('WITH UR')
  })
})
