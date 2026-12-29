import { describe, expect, it, vi } from 'vitest'
import { MetadataCache } from '../../src/host/services/metadata-cache.ts'

describe('MetadataCache', () => {
  it('TTL 内命中缓存，不重复调用 producer', async () => {
    const cache = new MetadataCache(1000)
    const producer = vi.fn(async () => ['orders'])
    const fp = '1:2:3:4'
    expect(await cache.get('db:ds1:order_db:' + fp, producer, fp)).toEqual(['orders'])
    expect(await cache.get('db:ds1:order_db:' + fp, producer, fp)).toEqual(['orders'])
    expect(producer).toHaveBeenCalledTimes(1)
    expect(cache.stats.hits).toBe(1)
    expect(cache.stats.misses).toBe(1)
  })

  it('force 绕过缓存并递增 forced 计数', async () => {
    const cache = new MetadataCache(1000)
    const producer = vi.fn(async () => ['a'])
    const fp = 'fp'
    await cache.get('ds:ds1:' + fp, producer, fp)
    await cache.get('ds:ds1:' + fp, producer, fp, true)
    expect(producer).toHaveBeenCalledTimes(2)
    expect(cache.stats.forced).toBe(1)
  })

  it('身份指纹变化自动失效', async () => {
    const cache = new MetadataCache(1000)
    const producer = vi.fn(async () => ['a'])
    await cache.get('ds:ds1:fp1', producer, 'fp1')
    await cache.get('ds:ds1:fp2', producer, 'fp2')
    expect(producer).toHaveBeenCalledTimes(2)
  })

  it('分级失效：db 与 table 仅影响对应子树', async () => {
    const cache = new MetadataCache(1000)
    const p = async () => ['x']
    await cache.get('db:ds1:dbA:fp', p, 'fp')
    await cache.get('cols:ds1:dbA:t1:fp', p, 'fp')
    await cache.get('db:ds1:dbB:fp', p, 'fp')
    expect(cache.invalidateTable('ds1', 'dbA', 't1')).toBe(1)
    expect(cache.info().some(e => e.key.includes('dbA:t1'))).toBe(false)
    expect(cache.invalidateDb('ds1', 'dbA')).toBe(1)
    expect(cache.invalidateDs('ds1')).toBe(1)
    expect(cache.stats.entries).toBe(0)
  })

  it('相同 key 并发加载去重', async () => {
    const cache = new MetadataCache(1000)
    const producer = vi.fn(async () => {
      await new Promise(r => setTimeout(r, 10))
      return ['ok']
    })
    const [a, b] = await Promise.all([
      cache.get('ds:ds1:fp', producer, 'fp'),
      cache.get('ds:ds1:fp', producer, 'fp'),
    ])
    expect(a).toEqual(['ok'])
    expect(b).toEqual(['ok'])
    expect(producer).toHaveBeenCalledTimes(1)
  })
})
