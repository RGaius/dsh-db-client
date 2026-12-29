import { AsyncLocalStorage } from 'node:async_hooks'
import {
  localizeLiteral,
  normalizeLocale,
  translate,
  type Locale,
} from '../shared/i18n.ts'

const requestLocale = new AsyncLocalStorage<Locale>()

/** Run a request / unit of work under the given locale; defaults to zh. */
export function withLocale<T>(locale: string | null | undefined, fn: () => T): T {
  return requestLocale.run(normalizeLocale(locale), fn)
}

export function localeOf(): Locale {
  return requestLocale.getStore() ?? 'zh'
}

/** Translate a key using the active request locale. */
export function t(key: string, params?: Record<string, string | number>): string {
  return translate(localeOf(), key, params)
}

/** Localize a canonical Chinese literal (built-in driver descriptors, default groups). */
export function localize(value: string): string {
  return localizeLiteral(localeOf(), value)
}

/**
 * Extract the locale from the request's explicit `X-DSH-Locale` header or
 * `?locale=` query. Browser `Accept-Language` is intentionally ignored: the
 * host's DSH locale preference is authoritative and is pushed by the iframe.
 */
export function localeFromRequest(req: { headers: Record<string, unknown>; url?: string }): Locale {
  const header = req.headers['x-dsh-locale']
  const raw = Array.isArray(header) ? header[0] : typeof header === 'string' ? header : undefined
  if (raw) return normalizeLocale(raw)
  try {
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams.get('locale')
    if (query) return normalizeLocale(query)
  } catch { /* ignore malformed URL */ }
  return 'zh'
}
