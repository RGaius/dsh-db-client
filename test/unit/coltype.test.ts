import { describe, expect, it } from 'vitest'
import { normalizeColumnType } from '../../src/host/drivers/coltype.ts'

describe('normalizeColumnType', () => {
  it('maps PostgreSQL OIDs to readable type names', () => {
    expect(normalizeColumnType(1114, 'PostgreSQL')).toBe('timestamp')
    expect(normalizeColumnType(1184, 'PostgreSQL')).toBe('timestamptz')
    expect(normalizeColumnType(1082, 'PostgreSQL')).toBe('date')
    expect(normalizeColumnType(1083, 'PostgreSQL')).toBe('time')
    expect(normalizeColumnType(1266, 'PostgreSQL')).toBe('timetz')
    expect(normalizeColumnType(3802, 'PostgreSQL')).toBe('jsonb')
    expect(normalizeColumnType(114, 'PostgreSQL')).toBe('json')
    expect(normalizeColumnType(16, 'PostgreSQL')).toBe('boolean')
    expect(normalizeColumnType(2950, 'PostgreSQL')).toBe('uuid')
    expect(normalizeColumnType(25, 'PostgreSQL')).toBe('text')
  })

  it('maps MySQL FieldType codes to readable type names', () => {
    expect(normalizeColumnType(12, 'MySQL')).toBe('datetime')
    expect(normalizeColumnType(7, 'MySQL')).toBe('timestamp')
    expect(normalizeColumnType(10, 'MySQL')).toBe('date')
    expect(normalizeColumnType(11, 'MySQL')).toBe('time')
    expect(normalizeColumnType(245, 'MySQL')).toBe('json')
    expect(normalizeColumnType(8, 'MySQL')).toBe('bigint')
    expect(normalizeColumnType(253, 'MySQL')).toBe('varchar')
    expect(normalizeColumnType(252, 'MySQL')).toBe('blob')
  })

  it('respects dialect for ambiguous codes and simplifies long type names', () => {
    expect(normalizeColumnType(16, 'MySQL')).toBe('bit')
    expect(normalizeColumnType('timestamp without time zone', 'PostgreSQL')).toBe('timestamp')
    expect(normalizeColumnType('timestamp with time zone', 'PostgreSQL')).toBe('timestamptz')
    expect(normalizeColumnType('character varying', 'PostgreSQL')).toBe('varchar')
    expect(normalizeColumnType('string')).toBe('string')
    expect(normalizeColumnType(undefined)).toBe('')
  })

  it('recognizes domestic dialect aliases for PG / MySQL families', () => {
    for (const dialect of ['Kingbase', 'openGauss', 'GaussDB']) {
      expect(normalizeColumnType(1114, dialect), dialect).toBe('timestamp')
      expect(normalizeColumnType(2950, dialect), dialect).toBe('uuid')
    }
    for (const dialect of ['TiDB', 'PolarDB', 'TDSQL']) {
      expect(normalizeColumnType(12, dialect), dialect).toBe('datetime')
      expect(normalizeColumnType(253, dialect), dialect).toBe('varchar')
    }
  })
})
