import { t } from '../i18n.ts'

type OptionalPackage = 'oracledb' | 'mssql' | 'ibm_db' | 'dmdb' | 'pg-opengauss'

const cache = new Map<OptionalPackage, Promise<unknown>>()

/**
 * Lazily import a database driver package. Drivers stay optional at runtime so a
 * missing native dependency only fails when that data source type is actually used.
 */
export function loadOptionalPackage(specifier: OptionalPackage): Promise<any> {
  const existing = cache.get(specifier)
  if (existing) return existing
  const loading = (async () => {
    try {
      const mod: any = await import(specifier)
      return mod?.default ?? mod
    } catch (err) {
      cache.delete(specifier)
      throw new Error(t('err.driverPackageMissing', {
        pkg: specifier,
        detail: (err as Error).message,
      }))
    }
  })()
  cache.set(specifier, loading)
  return loading
}

/** Test hook: forget cached imports. */
export function resetOptionalPackageCache(): void {
  cache.clear()
}
