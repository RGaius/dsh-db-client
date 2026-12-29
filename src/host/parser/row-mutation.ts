import { t } from '../i18n.ts'
import { SQL_IDENT } from '../drivers/ident.ts'

const IDENT = SQL_IDENT

export type RowMutationAction = 'insert' | 'update' | 'delete'

export interface RowMutationSpec {
  action: RowMutationAction
  dialect: string
  schema: string
  table: string
  allowedColumns: string[]
  primaryKeys: string[]
  values?: Record<string, unknown>
  keyValues?: Record<string, unknown>
}

function assertIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(t('err.illegalColumn', { name }))
  return name
}

interface MutationStyle {
  quote(name: string): string
  placeholder(index: number): string
}

/**
 * Dialect-specific identifier quoting and bind placeholder style:
 * - MySQL / OceanBase / DB2: backticks or double quotes + `?`
 * - PostgreSQL: double quotes + `$n`
 * - Oracle: double quotes + `:n`
 * - SQL Server: [brackets] + `@pN`
 */
export function mutationStyle(dialect: string): MutationStyle {
  const d = dialect.toLowerCase()
  const oracle = d.includes('oracle') || d.includes('plsql')
  const dameng = d.includes('dameng') || d === 'dm' || d === 'dm8'
  const postgres = d.includes('postgres') || d.includes('kingbase') || d.includes('opengauss') || d.includes('gaussdb')
  const sqlServer = d.includes('sql server') || d.includes('sqlserver') || d.includes('mssql') || d.includes('transact')
  const mysql = !oracle && !dameng && (d.includes('mysql') || d.includes('mariadb') || d.includes('oceanbase') || d.includes('tidb') || d.includes('polardb') || d.includes('tdsql'))
  if (oracle) {
    return { quote: name => `"${assertIdent(name)}"`, placeholder: i => `:p${i}` }
  }
  if (dameng) {
    return { quote: name => `"${assertIdent(name)}"`, placeholder: () => '?' }
  }
  if (sqlServer) {
    return { quote: name => `[${assertIdent(name)}]`, placeholder: i => `@p${i}` }
  }
  if (postgres) {
    return { quote: name => `"${assertIdent(name)}"`, placeholder: i => `$${i}` }
  }
  if (mysql) {
    return { quote: name => `\`${assertIdent(name)}\``, placeholder: () => '?' }
  }
  // DB2 and other standard SQL dialects.
  return { quote: name => `"${assertIdent(name)}"`, placeholder: () => '?' }
}

/** 生成参数化 INSERT / UPDATE / DELETE；标识符白名单校验，值全部走绑定参数 */
export function buildRowMutation(spec: RowMutationSpec): { sql: string; params: unknown[] } {
  const style = mutationStyle(spec.dialect)
  if (!IDENT.test(spec.schema) || !IDENT.test(spec.table)) throw new Error(t('err.illegalTable'))
  const table = `${style.quote(spec.schema)}.${style.quote(spec.table)}`
  const params: unknown[] = []
  const ph = (value: unknown) => {
    params.push(value)
    return style.placeholder(params.length)
  }

  const allowed = new Set(spec.allowedColumns)
  if (!allowed.size) throw new Error(t('err.noColumns'))
  const checkCol = (name: string) => {
    if (!allowed.has(name)) throw new Error(t('err.unknownColumn', { name }))
    return style.quote(name)
  }

  if (spec.action === 'insert') {
    const entries = Object.entries(spec.values ?? {})
    if (!entries.length) throw new Error(t('err.noInsertFields'))
    const cols: string[] = []
    const marks: string[] = []
    for (const [k, v] of entries) {
      cols.push(checkCol(k))
      marks.push(ph(v))
    }
    return { sql: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${marks.join(', ')})`, params }
  }

  const pks = spec.primaryKeys
  if (!pks.length) throw new Error(t('err.noPrimaryKey'))
  const keys = spec.keyValues ?? {}
  for (const pk of pks) {
    const val = keys[pk]
    if (val === undefined || val === null) throw new Error(t('err.missingPkValue', { pk }))
  }

  const buildWhere = () => ` WHERE ${pks.map(pk => `${checkCol(pk)} = ${ph(keys[pk])}`).join(' AND ')}`

  if (spec.action === 'delete') {
    return { sql: `DELETE FROM ${table}${buildWhere()}`, params }
  }

  const changes = Object.entries(spec.values ?? {}).filter(([k]) => !pks.includes(k))
  if (!changes.length) throw new Error(t('err.noChanges'))
  const sets = changes.map(([k, v]) => `${checkCol(k)} = ${ph(v)}`)
  return { sql: `UPDATE ${table} SET ${sets.join(', ')}${buildWhere()}`, params }
}
