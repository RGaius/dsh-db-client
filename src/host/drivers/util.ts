import type { ExecutionResult } from '../../shared/types.ts'

export function nowMs(): number { return Date.now() }

/** Case-insensitive column lookup for Oracle-ish drivers that may upper-case unquoted aliases. */
export function pick(row: Record<string, unknown> | undefined | null, key: string): unknown {
  if (!row) return undefined
  if (key in row) return row[key]
  const upper = key.toUpperCase()
  if (upper in row) return row[upper]
  const lower = key.toLowerCase()
  for (const k of Object.keys(row)) if (k.toLowerCase() === lower) return row[k]
  return undefined
}

export function textOf(row: Record<string, unknown> | undefined | null, key: string): string {
  const v = pick(row, key)
  return v === undefined || v === null ? '' : String(v)
}

/** Convert driver-specific cell values into JSON-safe transport values. */
export function cellValue(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'bigint') return v.toString()
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex')}`
  if (Array.isArray(v)) return v.map(cellValue)
  if (v && typeof v === 'object') {
    // node-oracledb / ibm_db LOB-like objects expose a string or buffer payload.
    const obj = v as { toString?: () => string }
    if (typeof obj.toString === 'function' && obj.toString !== Object.prototype.toString) return obj.toString()
  }
  return v
}

/** Convert an error thrown by a driver into the ExecutionResult error shape. */
export function errorOf(err: unknown): NonNullable<ExecutionResult['error']> {
  const e = err as { code?: string | number; message?: string; sqlState?: string; state?: string; errorCode?: number; errorNum?: number }
  const code = e.code !== undefined
    ? String(e.code)
    : e.errorCode !== undefined
      ? String(e.errorCode)
      : e.errorNum !== undefined ? String(e.errorNum) : undefined
  return {
    code,
    message: e.message ?? String(err),
    sqlState: e.sqlState ?? e.state,
  }
}

/**
 * Build an expanded OR predicate for composite-key keyset pagination:
 * `(pk1 > v1) OR (pk1 = v1 AND pk2 > v2) OR ...`.
 * Works on MySQL 5.7, Oracle, SQL Server, DB2 and OceanBase (no row-constructor dependency).
 */
export function expandCursorPredicate(
  pkCols: string[],
  quote: (name: string) => string,
  bind: (value: unknown) => string,
  vals: unknown[],
): string {
  const branches: string[] = []
  for (let k = 0; k < pkCols.length; k++) {
    const parts: string[] = []
    for (let j = 0; j < k; j++) parts.push(`${quote(pkCols[j])} = ${bind(vals[j])}`)
    parts.push(`${quote(pkCols[k])} > ${bind(vals[k])}`)
    branches.push(`(${parts.join(' AND ')})`)
  }
  return `(${branches.join(' OR ')})`
}

/** Oracle-maintained schemas hidden from the object tree. */
export const ORACLE_SYSTEM_SCHEMAS = [
  'SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS', 'ORDDATA',
  'ORDPLUGINS', 'WMSYS', 'OLAPSYS', 'LBACSYS', 'DVSYS', 'DVF', 'AUDSYS', 'GSMADMIN_INTERNAL',
  'APPQOSSYS', 'OJVMSYS', 'DBSFWUSER', 'REMOTE_SCHEDULER_AGENT', 'SYS$UMF', 'GGSYS',
]
