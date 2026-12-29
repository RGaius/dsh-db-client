import type { DataSourceDriver } from './types.ts'
import { t } from '../i18n.ts'

/** 驱动注册表：新增数据源只需实现 DataSourceDriver 并 register() */
export class DriverRegistry {
  private readonly drivers = new Map<string, DataSourceDriver>()

  register(driver: DataSourceDriver): void {
    this.drivers.set(driver.type, driver)
  }

  get(type: string): DataSourceDriver | undefined {
    return this.drivers.get(type)
  }

  require(type: string): DataSourceDriver {
    const driver = this.drivers.get(type)
    if (!driver) throw new Error(t('err.driverNotRegistered', { type }))
    return driver
  }

  list(): DataSourceDriver[] {
    return [...this.drivers.values()]
  }
}
