import { describe, expect, it } from 'vitest'
import {
  DICTIONARIES,
  TEXT_KEY_MAP,
  en,
  localizeLiteral,
  normalizeLocale,
  translate,
  zh,
} from '../../src/shared/i18n.ts'
import { localeFromRequest, localize, t, withLocale } from '../../src/host/i18n.ts'
import { assessRisk } from '../../src/host/parser/risk.ts'
import { buildRowMutation } from '../../src/host/parser/row-mutation.ts'

describe('shared i18n dictionaries', () => {
  it('keeps zh and en key sets identical and non-empty', () => {
    expect(Object.keys(zh).length).toBeGreaterThan(200)
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const [key, value] of Object.entries(DICTIONARIES)) {
      expect(Object.values(value).every(v => typeof v === 'string' && v.length > 0)).toBe(true)
      expect(key === 'zh' || key === 'en').toBe(true)
    }
  })

  it('maps every canonical Chinese literal to an existing dictionary key', () => {
    for (const [literal, key] of Object.entries(TEXT_KEY_MAP)) {
      expect(zh[key], `missing translation key for "${literal}"`).toBe(literal)
    }
  })

  it('normalizes locale tags and interpolates placeholders', () => {
    expect(normalizeLocale('zh-CN')).toBe('zh')
    expect(normalizeLocale('zh_Hans')).toBe('zh')
    expect(normalizeLocale('en-US')).toBe('en')
    expect(normalizeLocale('*')).toBe('en')
    expect(normalizeLocale(undefined)).toBe('zh')
    expect(translate('en', 'err.credentialUnresolved', { name: 'MY_PW' })).toContain('MY_PW')
    expect(translate('zh', 'group.connectionCount', { n: 3 })).toBe('3 个连接')
    expect(translate('en', 'group.connectionCount', { n: 3 })).toBe('3 connection(s)')
    expect(translate('en', 'nonexistent.key')).toBe('nonexistent.key')
  })

  it('localizes canonical driver/group literals and passes third-party text through', () => {
    expect(localizeLiteral('en', '关系型')).toBe('Relational')
    expect(localizeLiteral('en', '未分组')).toBe('Ungrouped')
    expect(localizeLiteral('en', 'CustomDriver')).toBe('CustomDriver')
    expect(localizeLiteral('zh', '关系型')).toBe('关系型')
  })
})

describe('host request locale context', () => {
  it('resolves only explicit X-DSH-Locale / ?locale= and ignores Accept-Language', () => {
    expect(localeFromRequest({ headers: { 'accept-language': '*' } })).toBe('zh')
    expect(localeFromRequest({ headers: { 'accept-language': 'en-US,en;q=0.9' } })).toBe('zh')
    expect(localeFromRequest({ headers: { 'x-dsh-locale': 'en-US' } })).toBe('en')
    expect(localeFromRequest({ headers: {}, url: '/api/x?locale=en' })).toBe('en')
  })

  it('isolates concurrent async tasks by locale', async () => {
    const run = async (locale: string) => withLocale(locale, async () => {
      await Promise.resolve()
      return { reason: t('risk.ddl'), label: localize('生产环境') }
    })
    const [enRes, zhRes] = await Promise.all([run('en'), run('zh')])
    expect(enRes.reason).toContain('DDL / privilege change')
    expect(enRes.label).toBe('Production')
    expect(zhRes.reason).toContain('DDL / 权限变更')
    expect(zhRes.label).toBe('生产环境')
  })

  it('localizes risk reasons and row-mutation errors through the active context', () => {
    expect(withLocale('en', () => assessRisk('DROP TABLE users').reason)).toContain('irreversible')
    expect(withLocale('zh', () => assessRisk('DROP TABLE users').reason)).toContain('不可逆')
    expect(() => withLocale('en', () => buildRowMutation({
      action: 'update', dialect: 'MySQL', schema: 'db', table: 't',
      allowedColumns: ['id'], primaryKeys: ['id'],
      values: { name: 'x' }, keyValues: { id: 1 },
    }))).toThrow(/Unknown column/)
  })
})
