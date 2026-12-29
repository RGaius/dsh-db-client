import type {
  ConnectionTestResult,
  DataSourceConfig,
  DriverDescriptor,
  ExecutionResult,
  MetadataNode,
  RunOptions,
  Statement,
  TableDataOptions,
  TableDdlResult,
  TableRef,
} from '../../shared/types.ts'

export interface DriverSession {
  readonly id: string
  readonly connectionId: string
  readonly type: string
  readonly autoCommit: boolean
  inTransaction: boolean
  exec(statement: Statement, options: RunOptions): Promise<ExecutionResult>
  /** 参数化执行（行级增删改使用），避免将用户输入拼进 SQL 文本 */
  execParams?(sql: string, params: unknown[], options: RunOptions): Promise<ExecutionResult>
  getMetadata(scope?: string[]): Promise<MetadataNode[]>
  readTableData?(target: TableRef, opts: TableDataOptions): Promise<ExecutionResult>
  getTableDdl?(target: TableRef): Promise<TableDdlResult>
  getPrimaryKeyColumns?(target: TableRef): Promise<string[]>
  /** 当前会话默认 schema（Oracle/DB2 等未限定表名的 SELECT 行编辑定位用） */
  defaultSchema?(): Promise<string | undefined>
  /** 将标识符大小写折叠规则应用到 schema/表名（如 Oracle/DB2 默认大写） */
  canonicalTableRef?(target: TableRef): Promise<TableRef>
  begin(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  close(): Promise<void>
  kill?(): Promise<void>
  /** 底层物理连接被服务端关闭（如空闲超时）时返回 true，供引擎自动重建或报错 */
  isBroken?(): boolean
  brokenReason?(): string | undefined
  /** 可选探活（驱动可在空闲一段时间后 ping 物理连接），返回 false 时引擎会重建会话 */
  verifyAlive?(): Promise<boolean>
}

export interface DriverContext {
  /** 解析 env(VAR) 凭据引用（SSH 密码等），由宿主注入 */
  resolveRef?: (ref: string) => string | undefined
}

export interface DataSourceDriver extends DriverDescriptor {
  testConnection(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<ConnectionTestResult>
  openSession(config: DataSourceConfig, secret?: string, context?: DriverContext): Promise<DriverSession>
  getMetadata(session: DriverSession, scope?: string[]): Promise<MetadataNode[]>
  readTableData?(session: DriverSession, target: TableRef, opts: TableDataOptions): Promise<ExecutionResult>
  getTableDdl?(session: DriverSession, target: TableRef): Promise<TableDdlResult>
  getPrimaryKeyColumns?(session: DriverSession, target: TableRef): Promise<string[]>
  /** 连接配置相关的实际方言（如 OceanBase Oracle 模式返回 Oracle） */
  resolveDialect?(config: DataSourceConfig): string
}
