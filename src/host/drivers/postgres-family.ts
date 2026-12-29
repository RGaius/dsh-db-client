import { PostgresDriver, postgresFields } from './postgres.ts'
import { loadOptionalPackage } from './optional.ts'

/**
 * PostgreSQL-protocol compatible domestic databases. KingbaseES talks the
 * standard PostgreSQL protocol; openGauss/GaussDB additionally needs the
 * pg-opengauss client for sha256 authentication.
 */
export class KingbaseDriver extends PostgresDriver {
  override readonly type = 'kingbase'
  override readonly label = '人大金仓 KingbaseES'
  override readonly badge = 'KES'
  override readonly badgeClass = 'kingbase'
  override readonly description = '人大金仓 KingbaseES V8/V9，PostgreSQL 协议兼容，支持 information_schema 与 pg_catalog 元数据'
  override readonly dialect = 'Kingbase'
  override readonly defaultPort = 54321
  override readonly fields = postgresFields({ port: 54321, username: 'system', database: 'test' })
}

export class OpenGaussDriver extends PostgresDriver {
  override readonly type = 'opengauss'
  override readonly label = 'openGauss / GaussDB'
  override readonly badge = 'oG'
  override readonly badgeClass = 'opengauss'
  override readonly description = 'openGauss / GaussDB，PostgreSQL 协议兼容，基于 pg-opengauss 驱动支持 sha256 认证'
  override readonly dialect = 'openGauss'
  override readonly defaultPort = 5432
  override readonly fields = postgresFields({ port: 5432, username: 'omm', database: 'postgres' })

  protected override async loadPgModule(): Promise<any> {
    return loadOptionalPackage('pg-opengauss')
  }
}
