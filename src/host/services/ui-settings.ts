import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_UI_SETTINGS, type EntryPosition, type DbClientUiSettings } from '../../shared/types.ts'
import { t } from '../i18n.ts'

/** 仅接受 left / right，其它值（含空串、拼写错误）返回 undefined */
export function normalizeEntryPosition(value: unknown): EntryPosition | undefined {
  return value === 'left' || value === 'right' ? value : undefined
}

/**
 * 插件 UI 偏好存储（entryPosition 等），与连接/审计文件同目录持久化到 settings.json。
 * 写入失败会抛出异常，由路由层返回 400。
 */
export class UiSettingsService {
  private readonly file: string
  private current: DbClientUiSettings

  constructor(private readonly storageDir: string) {
    this.file = join(storageDir, 'settings.json')
    mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    this.current = this.load()
  }

  private load(): DbClientUiSettings {
    if (!existsSync(this.file)) return { ...DEFAULT_UI_SETTINGS }
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<DbClientUiSettings> | null
      return { entryPosition: normalizeEntryPosition(raw?.entryPosition) ?? DEFAULT_UI_SETTINGS.entryPosition }
    } catch {
      // 损坏/非 JSON 文件回退默认值，不阻塞插件启动
      return { ...DEFAULT_UI_SETTINGS }
    }
  }

  get(): DbClientUiSettings {
    return { ...this.current }
  }

  update(patch: Partial<DbClientUiSettings>): DbClientUiSettings {
    if (patch.entryPosition !== undefined) {
      const next = normalizeEntryPosition(patch.entryPosition)
      if (!next) throw new Error(t('err.invalidEntryPosition'))
      this.current = { ...this.current, entryPosition: next }
    }
    mkdirSync(this.storageDir, { recursive: true, mode: 0o700 })
    writeFileSync(this.file, JSON.stringify(this.current, null, 2), { mode: 0o600 })
    return this.get()
  }
}
