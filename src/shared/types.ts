export type DataSourceType = 'mysql' | 'postgresql' | 'redis' | (string & {})

export type GroupEnv = 'prod' | 'staging' | 'dev' | 'custom'

export interface DataSourceGroup {
  id: string
  name: string
  env: GroupEnv
  color: string
  order: number
  readOnly?: boolean
}

export interface DataSourceConfig {
  id: string
  name: string
  type: DataSourceType
  groupId: string
  host: string
  port: number
  database?: string
  username?: string
  passwordRef?: string
  options?: Record<string, unknown>
}

export interface ConfigFieldSchema {
  key: string
  label: string
  type: 'text' | 'number' | 'password' | 'select' | 'checkbox'
  section: string
  required?: boolean
  advanced?: boolean
  default?: unknown
  placeholder?: string
  note?: string
  options?: string[]
  when?: (values: Record<string, unknown>) => boolean
}

export interface DriverCapabilities {
  sql: boolean
  transaction: boolean
  schemaLevel: boolean
  cancel: boolean
  tableData: boolean
  ddl: boolean
}

export type DriverCategory = '关系型' | '键值型' | '分析型' | (string & {})

export interface DriverDescriptor {
  type: DataSourceType
  label: string
  category: DriverCategory
  badge: string
  badgeClass: string
  description: string
  dialect: string
  defaultPort: number
  ext?: boolean
  capabilities: DriverCapabilities
  fields: ConfigFieldSchema[]
}

export interface ConnectionTestResult {
  ok: boolean
  version?: string
  latencyMs: number
  error?: string
}

export interface MetadataNode {
  name: string
  kind: 'database' | 'schema' | 'table' | 'view' | 'column' | 'key' | 'db'
  type?: string
  children?: MetadataNode[]
}

export interface TableRef {
  schema?: string
  table: string
  kind?: 'table' | 'view' | 'key'
}

export interface TableDdlResult {
  ddl: string
  kind: 'table' | 'view' | 'key'
  dialect: string
  durationMs: number
  error?: { code?: string; message: string }
}

export interface TableDataOptions {
  limit: number
  cursor?: unknown
  offset?: number
  count?: boolean                                                        // 按需统计符合条件的总行数
  filters?: Array<{ column: string; op: 'eq' | 'like' | 'gt' | 'lt'; value: unknown }>
  search?: string                                                        // 跨列模糊筛选（列名取自元数据白名单）
  orderBy?: Array<{ column: string; dir: 'asc' | 'desc' }>
}

export interface Statement {
  text: string
  startLine: number
  endLine: number
  dialect: string
}

export interface StatementStatus {
  index: number
  startLine: number
  endLine: number
  text: string
  status: 'ok' | 'error' | 'skipped'
  error?: { code?: string; message: string }
}

export interface RunOptions {
  maxRows: number
  timeoutMs: number
  autoCommit: boolean
  signal?: AbortSignal
}

export interface EditableInfo {
  schema: string
  table: string
  primaryKeys: string[]
}

export interface ExecutionResult {
  columns?: Array<[string, string]>
  rows?: unknown[][]
  rowCount?: number
  affectedRows?: number
  ddl?: boolean
  editable?: EditableInfo
  redisKey?: { key: string; type: string; ttl: number; value: unknown }
  truncated?: boolean
  hasMore?: boolean
  nextCursor?: unknown
  totalRows?: number
  durationMs: number
  error?: { code?: string; message: string; sqlState?: string }
}

export interface RiskAssessment {
  level: 'low' | 'medium' | 'high'
  reason: string
}

export interface AuditRecord {
  id: string
  ts: number
  connectionId: string
  connectionName: string
  groupEnv: GroupEnv
  sql: string
  statementHash?: string
  risk: RiskAssessment['level']
  outcome: 'ok' | 'error' | 'cancelled'
  confirmed?: boolean
  confirmTokenDigest?: string
  durationMs: number
  detail?: string
}

export type EntryPosition = 'left' | 'right'

export interface DbClientUiSettings {
  /** 插件入口显示在左侧导航栏还是右侧边栏 */
  entryPosition: EntryPosition
}

export const DEFAULT_UI_SETTINGS: DbClientUiSettings = {
  entryPosition: 'left',
}

export interface DbClientConfig {
  defaultPageSize: number
  maxRowsPerPage: number
  maxOffset: number
  countThreshold: number
  metadataCacheTtlMs: number
  maxRows: number
  timeoutMs: number
  maxStatements: number
  maxExportRows: number
  auditEnabled: boolean
  storageDir?: string
}

export const DEFAULT_CONFIG: DbClientConfig = {
  defaultPageSize: 100,
  maxRowsPerPage: 500,
  maxOffset: 10000,
  countThreshold: 100000,
  metadataCacheTtlMs: 60000,
  maxRows: 500,
  timeoutMs: 30000,
  maxStatements: 50,
  maxExportRows: 10000,
  auditEnabled: true,
}
