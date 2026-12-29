import { DriverRegistry } from './registry.ts'
import { MysqlDriver } from './mysql.ts'
import { PostgresDriver } from './postgres.ts'
import { OceanBaseDriver } from './oceanbase.ts'
import { OracleDriver } from './oracle.ts'
import { SqlServerDriver } from './sqlserver.ts'
import { Db2Driver } from './db2.ts'
import { DamengDriver } from './dameng.ts'
import { KingbaseDriver, OpenGaussDriver } from './postgres-family.ts'
import { TidbDriver, PolarDbDriver, TdsqlDriver } from './mysql-family.ts'
import { RedisDriver } from './redis.ts'

export function createDefaultRegistry(): DriverRegistry {
  const registry = new DriverRegistry()
  // Relational drivers are grouped first so the client's category grouping stays contiguous;
  // Redis (key-value) is appended last.
  registry.register(new MysqlDriver())
  registry.register(new PostgresDriver())
  registry.register(new OceanBaseDriver())
  registry.register(new OracleDriver())
  registry.register(new SqlServerDriver())
  registry.register(new Db2Driver())
  // Domestic databases: Oracle-like (Dameng), PostgreSQL-compatible (KingbaseES / openGauss),
  // and MySQL-compatible (TiDB / PolarDB / TDSQL).
  registry.register(new DamengDriver())
  registry.register(new KingbaseDriver())
  registry.register(new OpenGaussDriver())
  registry.register(new TidbDriver())
  registry.register(new PolarDbDriver())
  registry.register(new TdsqlDriver())
  registry.register(new RedisDriver())
  return registry
}

export { DriverRegistry } from './registry.ts'
export type { DataSourceDriver, DriverSession } from './types.ts'
