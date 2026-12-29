export interface CacheEntry<T = unknown> {
  data: T
  ts: number
  hits: number
  count: number
  fingerprint: string
}

export interface CacheStats {
  hits: number
  misses: number
  forced: number
  invalidations: number
  entries: number
}

export interface CacheEntryInfo {
  key: string
  count: number
  ageMs: number
  hits: number
  stale: boolean
}

/** 三级元数据缓存（ds / db / cols），带身份指纹、TTL、in-flight 去重与分级失效 */
export class MetadataCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<unknown>>()
  readonly stats: CacheStats = { hits: 0, misses: 0, forced: 0, invalidations: 0, entries: 0 }

  constructor(private readonly ttlMs = 60000) {}

  static fingerprint(input: { host: string; port: number; database?: string; username?: string }): string {
    return `${input.host}:${input.port}:${input.database ?? ''}:${input.username ?? ''}`
  }

  static keyDs(connectionId: string, fp: string): string {
    return `ds:${connectionId}:${fp}`
  }

  static keyDb(connectionId: string, db: string, fp: string): string {
    return `db:${connectionId}:${db}:${fp}`
  }

  static keyCols(connectionId: string, db: string, table: string, fp: string): string {
    return `cols:${connectionId}:${db}:${table}:${fp}`
  }

  async get<T>(key: string, producer: () => Promise<T>, fingerprint: string, force = false): Promise<T> {
    const now = Date.now()
    const entry = this.entries.get(key)
    if (!force && entry && entry.fingerprint === fingerprint && now - entry.ts < this.ttlMs) {
      entry.hits++
      this.stats.hits++
      return entry.data as T
    }
    if (force) this.stats.forced++
    else this.stats.misses++

    if (!force && this.inflight.has(key)) {
      return this.inflight.get(key) as Promise<T>
    }

    const promise = Promise.resolve()
      .then(producer)
      .then(data => {
        this.entries.set(key, {
          data,
          ts: Date.now(),
          hits: 0,
          count: (entry?.count ?? 0) + 1,
          fingerprint,
        })
        this.stats.entries = this.entries.size
        return data
      })
      .finally(() => this.inflight.delete(key))

    this.inflight.set(key, promise)
    return promise
  }

  invalidate(predicate: (key: string) => boolean): number {
    let removed = 0
    for (const key of [...this.entries.keys()]) {
      if (predicate(key)) { this.entries.delete(key); removed++ }
    }
    this.stats.invalidations += removed
    this.stats.entries = this.entries.size
    return removed
  }

  invalidateDs(connectionId: string): number {
    return this.invalidate(k => k.startsWith(`ds:${connectionId}:`) || k.startsWith(`db:${connectionId}:`) || k.startsWith(`cols:${connectionId}:`))
  }

  invalidateDb(connectionId: string, db: string): number {
    return this.invalidate(k => k.startsWith(`db:${connectionId}:${db}:`) || k.startsWith(`cols:${connectionId}:${db}:`))
  }

  invalidateTable(connectionId: string, db: string, table: string): number {
    return this.invalidate(k => k.startsWith(`cols:${connectionId}:${db}:${table}:`))
  }

  /** 逻辑过期并释放条目内存，避免长期运行累积元数据快照 */
  expireAll(): void {
    this.entries.clear()
    this.stats.invalidations += this.stats.entries
    this.stats.entries = 0
  }

  clear(): number {
    return this.invalidate(() => true)
  }

  info(): CacheEntryInfo[] {
    const now = Date.now()
    return [...this.entries.entries()].map(([key, e]) => ({
      key,
      count: e.count,
      ageMs: now - e.ts,
      hits: e.hits,
      stale: now - e.ts >= this.ttlMs,
    }))
  }
}
