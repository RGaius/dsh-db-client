import type { ConfigFieldSchema } from '../../shared/types.ts'
import { MysqlDriver, mysqlFields } from './mysql.ts'

/**
 * MySQL-protocol compatible domestic databases. They share the MySQL wire
 * protocol, metadata queries and row-level editing logic; only identity,
 * default port/credentials, dialect label and description differ.
 */
class MysqlCompatDriver extends MysqlDriver {
  override readonly type: string = 'mysql'
  override readonly label: string = 'MySQL'
  override readonly badge: string = 'SQL'
  override readonly badgeClass: string = 'mysql'
  override readonly description: string = ''
  override readonly dialect: string = 'MySQL'
  override readonly defaultPort: number = 3306
  override readonly fields: ConfigFieldSchema[] = mysqlFields()
}

export class TidbDriver extends MysqlCompatDriver {
  override readonly type = 'tidb'
  override readonly label = 'TiDB'
  override readonly badge = 'TiDB'
  override readonly badgeClass = 'tidb'
  override readonly description = 'TiDB 6+，MySQL 协议兼容，支持分布式事务与 SHOW CREATE TABLE 查看 DDL'
  override readonly dialect = 'TiDB'
  override readonly defaultPort = 4000
  override readonly fields = mysqlFields({ port: 4000, username: 'root' })
}

export class PolarDbDriver extends MysqlCompatDriver {
  override readonly type = 'polardb'
  override readonly label = 'PolarDB MySQL'
  override readonly badge = 'PDB'
  override readonly badgeClass = 'polardb'
  override readonly description = '阿里云 PolarDB MySQL 版，兼容 MySQL 协议，支持事务与表数据浏览'
  override readonly dialect = 'PolarDB'
  override readonly defaultPort = 3306
  override readonly fields = mysqlFields({ port: 3306, username: 'root' })
}

export class TdsqlDriver extends MysqlCompatDriver {
  override readonly type = 'tdsql'
  override readonly label = 'TDSQL MySQL'
  override readonly badge = 'TDSQL'
  override readonly badgeClass = 'tdsql'
  override readonly description = '腾讯云 TDSQL MySQL 版，兼容 MySQL 协议，支持事务与表数据浏览'
  override readonly dialect = 'TDSQL'
  override readonly defaultPort = 3306
  override readonly fields = mysqlFields({ port: 3306, username: 'root' })
}
