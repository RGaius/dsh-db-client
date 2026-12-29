import { dictionaryOf, normalizeLocale, translate, type Locale } from '../shared/i18n.ts'

export const LOCALE_NS = 'dshDbClient'
export const LOCALE_MESSAGE = 'dsh-db-client:locale'
export const LOCALE_READY_MESSAGE = 'dsh-db-client:locale-ready'

export type Translator = (key: string, params?: Record<string, string | number>) => string

export function createTranslator(locale: Locale): Translator {
  return (key, params) => translate(locale, key, params)
}

export function hostDictionaries(): Record<Locale, Record<string, string>> {
  return { zh: dictionaryOf('zh'), en: dictionaryOf('en') }
}

export function localeFromNavigator(): Locale {
  try {
    return normalizeLocale(new URLSearchParams(location.search).get('locale') || navigator.language)
  } catch {
    return 'zh'
  }
}
