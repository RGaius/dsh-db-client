/**
 * Normalize driver-specific column type codes into readable, dialect-neutral names.
 *
 * PostgreSQL returns numeric OIDs (dataTypeID), MySQL returns numeric FieldType
 * codes (f.type), Oracle returns DB_TYPE_* codes (e.g. 2010 NUMBER), DB2 returns
 * ODBC SQL type codes. Without normalization the UI only sees "1114" / "12" and
 * cannot recognize temporal, JSON or boolean columns for specialized input controls.
 */

const PG_OID: Record<string, string> = {
  '16': 'boolean',
  '17': 'bytea',
  '18': 'char',
  '19': 'name',
  '20': 'int8',
  '21': 'int2',
  '23': 'int4',
  '25': 'text',
  '26': 'oid',
  '114': 'json',
  '142': 'xml',
  '700': 'float4',
  '701': 'float8',
  '829': 'macaddr',
  '869': 'inet',
  '1042': 'bpchar',
  '1043': 'varchar',
  '1082': 'date',
  '1083': 'time',
  '1114': 'timestamp',
  '1184': 'timestamptz',
  '1186': 'interval',
  '1236': 'timetz',
  '1266': 'timetz',
  '1560': 'bit',
  '1562': 'varbit',
  '1700': 'numeric',
  '2950': 'uuid',
  '3802': 'jsonb',
  '4089': 'tsvector',
}

const MYSQL_TYPE: Record<string, string> = {
  '1': 'tinyint',
  '2': 'smallint',
  '3': 'int',
  '4': 'float',
  '5': 'double',
  '6': 'null',
  '7': 'timestamp',
  '8': 'bigint',
  '9': 'mediumint',
  '10': 'date',
  '11': 'time',
  '12': 'datetime',
  '13': 'year',
  '14': 'date',
  '15': 'varchar',
  '16': 'bit',
  '245': 'json',
  '246': 'decimal',
  '247': 'enum',
  '248': 'set',
  '249': 'tinyblob',
  '250': 'mediumblob',
  '251': 'mediumblob',
  '252': 'blob',
  '253': 'varchar',
  '254': 'char',
  '255': 'geometry',
}

/** node-oracledb DB_TYPE_* numeric values (v6+). */
const ORACLE_TYPE: Record<string, string> = {
  '2001': 'varchar2',
  '2002': 'nvarchar2',
  '2003': 'char',
  '2004': 'nchar',
  '2005': 'rowid',
  '2006': 'raw',
  '2007': 'binary_float',
  '2008': 'binary_double',
  '2009': 'binary_integer',
  '2010': 'number',
  '2011': 'date',
  '2012': 'timestamp',
  '2013': 'timestamptz',
  '2014': 'timestampltz',
  '2015': 'interval_ds',
  '2016': 'interval_ym',
  '2017': 'clob',
  '2018': 'nclob',
  '2019': 'blob',
  '2020': 'bfile',
  '2021': 'cursor',
  '2022': 'boolean',
  '2023': 'object',
  '2024': 'long',
  '2025': 'long_raw',
  '2027': 'json',
  '2031': 'long_nvarchar',
  '2032': 'xmltype',
  '2033': 'vector',
}

/** DB2 ODBC SQL type codes. */
const DB2_TYPE: Record<string, string> = {
  '1': 'char',
  '2': 'numeric',
  '3': 'decimal',
  '4': 'integer',
  '5': 'smallint',
  '6': 'float',
  '7': 'real',
  '8': 'double',
  '-1': 'longvarchar',
  '-2': 'binary',
  '-3': 'varbinary',
  '-4': 'longvarbinary',
  '-5': 'bigint',
  '-8': 'wchar',
  '-9': 'wvarchar',
  '9': 'date',
  '10': 'time',
  '11': 'timestamp',
  '12': 'varchar',
  '91': 'date',
  '92': 'time',
  '93': 'timestamp',
  '241': 'boolean',
  '2004': 'blob',
  '2005': 'clob',
  '2006': 'dbclob',
}

/** DM8 DBType numeric codes returned by dmdb Metadata.dbType. */
const DAMENG_TYPE: Record<string, string> = {
  '0': 'char',
  '1': 'varchar2',
  '2': 'varchar',
  '3': 'bit',
  '5': 'tinyint',
  '6': 'smallint',
  '7': 'int',
  '8': 'bigint',
  '9': 'decimal',
  '10': 'real',
  '11': 'double',
  '12': 'blob',
  '13': 'boolean',
  '14': 'date',
  '15': 'time',
  '16': 'datetime',
  '17': 'binary',
  '18': 'varbinary',
  '19': 'clob',
  '20': 'interval_ym',
  '21': 'interval_dt',
  '22': 'timetz',
  '23': 'datetimetz',
  '24': 'decimal',
  '25': 'decimal',
  '26': 'datetime',
  '27': 'datetimetz',
  '28': 'rowid',
}

const PG_TYPE_ALIAS: Record<string, string> = {
  'timestamp without time zone': 'timestamp',
  'timestamp with time zone': 'timestamptz',
  'time without time zone': 'time',
  'time with time zone': 'timetz',
  'character varying': 'varchar',
  'character': 'char',
  'double precision': 'float8',
  'real': 'float4',
  'integer': 'int4',
  'bigint': 'int8',
  'smallint': 'int2',
  'boolean': 'boolean',
}

/** Dialect-specific readable aliases (name → normalized name). */
const DIALECT_ALIAS: Record<string, Record<string, string>> = {
  oracle: {
    'varchar2': 'varchar2',
    'nvarchar2': 'nvarchar2',
    'number': 'number',
    'binary_float': 'binary_float',
    'binary_double': 'binary_double',
    'timestamp with time zone': 'timestamptz',
    'timestamp with local time zone': 'timestampltz',
  },
  sqlserver: {
    'uniqueidentifier': 'uuid',
    'bit': 'boolean',
    'ntext': 'text',
    'image': 'binary',
    'smalldatetime': 'datetime',
    'datetime2': 'datetime',
    'datetimeoffset': 'datetime',
    'money': 'decimal',
    'smallmoney': 'decimal',
  },
  db2: {
    'character': 'char',
    'varchar': 'varchar',
    'graphic': 'graphic',
    'vargraphic': 'vargraphic',
    'double precision': 'double',
  },
  dameng: {
    'varchar2': 'varchar2',
    'nvarchar2': 'nvarchar2',
    'number': 'number',
    'binary_float': 'binary_float',
    'binary_double': 'binary_double',
    'datetime': 'datetime',
    'timestamp with time zone': 'timestamptz',
    'timestamp with local time zone': 'timestampltz',
  },
}

function dialectKind(dialect?: string): 'pg' | 'mysql' | 'oracle' | 'db2' | 'sqlserver' | 'dameng' | undefined {
  const d = (dialect ?? '').toLowerCase()
  if (!d) return undefined
  if (d.includes('postgres') || d.includes('kingbase') || d.includes('opengauss') || d.includes('gaussdb')) return 'pg'
  if (d.includes('dameng') || d === 'dm' || d === 'dm8') return 'dameng'
  if (d.includes('oracle') || d.includes('plsql')) return 'oracle'
  if (d.includes('sql server') || d.includes('sqlserver') || d.includes('mssql') || d.includes('transact')) return 'sqlserver'
  if (d.includes('db2')) return 'db2'
  if (d.includes('mysql') || d.includes('mariadb') || d.includes('oceanbase') || d.includes('tidb') || d.includes('polardb') || d.includes('tdsql')) return 'mysql'
  return undefined
}

/** Convert a raw driver type code or type name into a compact readable name. */
export function normalizeColumnType(raw: string | number | undefined | null, dialect?: string): string {
  if (raw === undefined || raw === null) return ''
  const s = String(raw).trim()
  if (!s) return ''
  const kind = dialectKind(dialect)
  if (/^\d+$/.test(s) || /^-\d+$/.test(s)) {
    if (kind === 'pg') return PG_OID[s] ?? `oid:${s}`
    if (kind === 'mysql') return MYSQL_TYPE[s] ?? `type:${s}`
    if (kind === 'oracle') return ORACLE_TYPE[s] ?? `type:${s}`
    if (kind === 'dameng') return DAMENG_TYPE[s] ?? `type:${s}`
    if (kind === 'db2') return DB2_TYPE[s] ?? `type:${s}`
    return PG_OID[s] ?? MYSQL_TYPE[s] ?? ORACLE_TYPE[s] ?? s
  }
  const lower = s.toLowerCase().replace(/\([^()]*\)/g, ' ').replace(/\s+/g, ' ').trim()
  const base = PG_TYPE_ALIAS[lower] ?? lower
  if (kind === 'sqlserver' || kind === 'db2') {
    return DIALECT_ALIAS[kind][base] ?? base
  }
  if (kind === 'oracle') {
    return DIALECT_ALIAS.oracle[base] ?? base
  }
  if (kind === 'dameng') {
    return DIALECT_ALIAS.dameng[base] ?? DIALECT_ALIAS.oracle[base] ?? base
  }
  return base
}
