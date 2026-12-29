import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG, type DbClientConfig } from '../../shared/types.ts'
import { createDefaultRegistry, type DriverRegistry } from '../drivers/index.ts'
import { DataSourceService, type CredentialResolver } from './datasource.ts'
import { MetadataCache } from './metadata-cache.ts'
import { AuditService } from './audit.ts'
import { QueryEngine } from './query-engine.ts'
import { UiSettingsService } from './ui-settings.ts'

export interface DbClientServices {
  config: DbClientConfig
  datasources: DataSourceService
  registry: DriverRegistry
  cache: MetadataCache
  audit: AuditService
  uiSettings: UiSettingsService
  engine: QueryEngine
}

export function createDbClient(
  overrides: Partial<DbClientConfig> = {},
  options: { registry?: DriverRegistry; resolveCredential?: CredentialResolver } = {},
): DbClientServices {
  const config: DbClientConfig = { ...DEFAULT_CONFIG, ...overrides }
  const storageDir = config.storageDir ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'dsh-db-client')
  const registry = options.registry ?? createDefaultRegistry()
  const datasources = new DataSourceService(storageDir, options.resolveCredential)
  const cache = new MetadataCache(config.metadataCacheTtlMs)
  const audit = new AuditService(storageDir, config.auditEnabled)
  const uiSettings = new UiSettingsService(storageDir)
  const engine = new QueryEngine(datasources, registry, cache, audit, config)
  return { config, datasources, registry, cache, audit, uiSettings, engine }
}
