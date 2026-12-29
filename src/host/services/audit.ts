import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AuditRecord } from '../../shared/types.ts'

export interface AuditQuery {
  limit?: number
  offset?: number
  connectionId?: string
  risk?: string
  outcome?: string
}

export class AuditService {
  private readonly file: string
  /** 进程内缓存，避免每次 list 都全量读取并解析审计文件 */
  private cache?: AuditRecord[]
  constructor(storageDir: string, private readonly enabled = true) {
    mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    this.file = join(storageDir, 'audit.jsonl')
  }

  append(record: Omit<AuditRecord, 'id' | 'ts'>): AuditRecord | undefined {
    if (!this.enabled) return undefined
    const full: AuditRecord = {
      ...record,
      id: `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
    }
    appendFileSync(this.file, JSON.stringify(full) + '\n', { mode: 0o600 })
    this.cache?.push(full)
    return full
  }

  private loadAll(): AuditRecord[] {
    if (this.cache) return this.cache
    const all: AuditRecord[] = []
    if (existsSync(this.file)) {
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          all.push(JSON.parse(line) as AuditRecord)
        } catch { /* skip truncated trailing line */ }
      }
    }
    this.cache = all
    return all
  }

  /** Newest-first audit records with optional filters and pagination. */
  list(query: AuditQuery = {}): { records: AuditRecord[]; total: number } {
    const all = this.loadAll().filter(rec => {
      if (query.connectionId && rec.connectionId !== query.connectionId) return false
      if (query.risk && rec.risk !== query.risk) return false
      if (query.outcome && rec.outcome !== query.outcome) return false
      return true
    })
    const ordered = [...all].reverse()
    const offset = Math.max(0, query.offset ?? 0)
    const limit = Math.max(1, Math.min(query.limit ?? 100, 500))
    return { records: ordered.slice(offset, offset + limit), total: ordered.length }
  }

  clear(): number {
    const total = this.loadAll().length
    if (!existsSync(this.file)) return 0
    writeFileSync(this.file, '', { mode: 0o600 })
    this.cache = []
    return total
  }
}
