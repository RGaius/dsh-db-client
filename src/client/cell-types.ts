/**
 * Specialized cell input classification and temporal format conversion.
 * Pure logic (no DOM) so it can be unit-tested independently.
 */

export type CellKind = 'datetime' | 'date' | 'time' | 'boolean' | 'json' | 'uuid' | 'binary' | 'text'

export interface CellFormat {
  id: string
  /** Literal display text, or an i18n key when labelKey is set. */
  label: string
  labelKey?: string
  placeholder: string
  native?: 'datetime-local' | 'date' | 'time'
  step?: string
  numeric?: boolean
  format(date: Date): string | number
}

export interface QuickOption {
  id: string
  label: string
  labelKey?: string
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

export const TIME_FORMATS: CellFormat[] = [
  {
    id: 'datetime',
    label: 'YYYY-MM-DD HH:mm:ss',
    placeholder: '2026-12-28 18:30:00',
    native: 'datetime-local',
    step: '1',
    format: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
  },
  {
    id: 'datetime-ms',
    label: 'YYYY-MM-DD HH:mm:ss.SSS',
    placeholder: '2026-12-28 18:30:00.000',
    native: 'datetime-local',
    step: '0.001',
    format: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`,
  },
  {
    id: 'iso',
    label: 'ISO 8601',
    placeholder: '2026-12-28T18:30:00.000Z',
    native: 'datetime-local',
    step: '1',
    format: d => d.toISOString(),
  },
  {
    id: 'date',
    label: 'YYYY-MM-DD',
    placeholder: '2026-12-28',
    native: 'date',
    format: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
  },
  {
    id: 'date-slash',
    label: 'YYYY/MM/DD',
    placeholder: '2026/12/28',
    native: 'date',
    format: d => `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`,
  },
  {
    id: 'time',
    label: 'HH:mm:ss',
    placeholder: '18:30:00',
    native: 'time',
    step: '1',
    format: d => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
  },
  {
    id: 'time-min',
    label: 'HH:mm',
    placeholder: '18:30',
    native: 'time',
    step: '60',
    format: d => `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  },
  {
    id: 'epoch-s',
    label: 'Unix s',
    labelKey: 'cell.fmt.epochS',
    placeholder: '1766922600',
    native: 'datetime-local',
    step: '1',
    numeric: true,
    format: d => Math.floor(d.getTime() / 1000),
  },
  {
    id: 'epoch-ms',
    label: 'Unix ms',
    labelKey: 'cell.fmt.epochMs',
    placeholder: '1766922600000',
    native: 'datetime-local',
    step: '1',
    numeric: true,
    format: d => d.getTime(),
  },
]

const FORMAT_BY_ID = new Map(TIME_FORMATS.map(f => [f.id, f]))

const KIND_FORMATS: Record<'datetime' | 'date' | 'time', string[]> = {
  datetime: ['datetime', 'datetime-ms', 'iso', 'epoch-s', 'epoch-ms'],
  date: ['date', 'date-slash'],
  time: ['time', 'time-min'],
}

const QUICK_OPTIONS: Partial<Record<CellKind, QuickOption[]>> = {
  boolean: [
    { id: 'true', label: 'true' },
    { id: 'false', label: 'false' },
    { id: 'NULL', label: 'NULL' },
  ],
  json: [
    { id: '{}', label: '{}' },
    { id: '[]', label: '[]' },
    { id: 'NULL', label: 'NULL' },
  ],
  uuid: [
    { id: '__uuid__', label: 'UUID', labelKey: 'cell.genUuid' },
    { id: 'NULL', label: 'NULL' },
  ],
}

/** Classify a normalized column type (also tolerating raw PG OIDs / MySQL codes). */
export function columnKind(rawType: string): CellKind {
  const s = String(rawType ?? '').trim().toLowerCase()
  if (!s) return 'text'
  if (/^(1114|1184|7|12)$/.test(s) || /timestamp|datetime/.test(s)) return 'datetime'
  if (/^(1082|10|14)$/.test(s) || s === 'date') return 'date'
  if (/^(1083|1266|1236|11)$/.test(s) || /^time|timetz/.test(s)) return 'time'
  if (/^(16|bool)/.test(s)) return 'boolean'
  if (/json/.test(s)) return 'json'
  if (/uuid/.test(s)) return 'uuid'
  if (/blob|bytea|binary|varbinary|bit$/.test(s)) return 'binary'
  return 'text'
}

export function formatsForKind(kind: CellKind): CellFormat[] {
  if (kind === 'datetime' || kind === 'date' || kind === 'time') {
    return KIND_FORMATS[kind].map(id => FORMAT_BY_ID.get(id)!).filter(Boolean)
  }
  return []
}

export function quickOptionsForKind(kind: CellKind): QuickOption[] {
  return QUICK_OPTIONS[kind] ?? []
}

export function formatById(id: string): CellFormat | undefined {
  return FORMAT_BY_ID.get(id)
}

export function defaultFormatFor(kind: CellKind): string {
  return formatsForKind(kind)[0]?.id ?? ''
}

/** Parse common date/time strings into a local Date. Returns null when unparseable. */
export function parseTemporal(text: string): Date | null {
  const s = String(text ?? '').trim()
  if (!s) return null
  if (/^-?\d+$/.test(s)) {
    const n = Number(s)
    const ms = Math.abs(n) < 1e11 ? n * 1000 : n
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d
  }
  // Explicit timezone / ISO instant: preserve the exact instant, then format in local time.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && /[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const parsed = Date.parse(s)
    return Number.isNaN(parsed) ? null : new Date(parsed)
  }
  const dateMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/)
  if (dateMatch) {
    const [, y, mo, da, hh = '0', mi = '0', ss = '0', ms = '0'] = dateMatch
    const d = new Date(Number(y), Number(mo) - 1, Number(da), Number(hh), Number(mi), Number(ss), Number(ms.padEnd(3, '0')))
    if (d.getFullYear() !== Number(y) || d.getMonth() !== Number(mo) - 1 || d.getDate() !== Number(da)) return null
    if (Number(hh) > 23 || Number(mi) > 59 || Number(ss) > 59) return null
    return d
  }
  const timeMatch = s.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.(\d{1,3}))?$/)
  if (timeMatch) {
    const [, hh, mi, ss = '0', ms = '0'] = timeMatch
    if (Number(hh) > 23 || Number(mi) > 59 || Number(ss) > 59) return null
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(hh), Number(mi), Number(ss), Number(ms.padEnd(3, '0')))
  }
  return null
}

/** Convert a native picker value to the text required by the selected format. */
export function nativeToFormat(nativeValue: string, fmt: CellFormat): string | number {
  const d = parseTemporal(nativeValue)
  if (!d) return ''
  return fmt.format(d)
}

export interface PickerOptions {
  enableTime: boolean
  noCalendar: boolean
  dateFormat: string
  enableSeconds: boolean
  time_24hr: boolean
  allowInput: boolean
}

/** flatpickr configuration for each temporal format. */
export function pickerOptions(fmt: CellFormat): PickerOptions {
  const base = { time_24hr: true, allowInput: true }
  switch (fmt.id) {
    case 'date':
      return { ...base, enableTime: false, noCalendar: false, dateFormat: 'Y-m-d', enableSeconds: false }
    case 'date-slash':
      return { ...base, enableTime: false, noCalendar: false, dateFormat: 'Y/m/d', enableSeconds: false }
    case 'time':
      return { ...base, enableTime: true, noCalendar: true, dateFormat: 'H:i:S', enableSeconds: true }
    case 'time-min':
      return { ...base, enableTime: true, noCalendar: true, dateFormat: 'H:i', enableSeconds: false }
    default:
      return { ...base, enableTime: true, noCalendar: false, dateFormat: 'Y-m-d H:i:S', enableSeconds: true }
  }
}

/** Format a Date with flatpickr's dateFormat tokens for prefilling the picker input. */
export function pickerValue(fmt: CellFormat, current: unknown): string {
  const d = parseTemporal(String(current ?? ''))
  if (!d) return ''
  return pickerOptions(fmt).dateFormat
    .replace(/Y/g, String(d.getFullYear()))
    .replace(/m/g, pad(d.getMonth() + 1))
    .replace(/d/g, pad(d.getDate()))
    .replace(/H/g, pad(d.getHours()))
    .replace(/i/g, pad(d.getMinutes()))
    .replace(/S/g, pad(d.getSeconds()))
}

/** Re-render a manually typed value under a different format, or null if unparseable. */
export function convertFormat(text: string, fmt: CellFormat): string | number | null {
  const d = parseTemporal(text)
  return d ? fmt.format(d) : null
}

/** Convert UI input into the value bound to the SQL parameter. */
export function normalizeCellValue(kind: CellKind, raw: string, fmtId?: string): unknown {
  const s = String(raw ?? '')
  if (!s.trim()) return null
  const fmt = fmtId ? FORMAT_BY_ID.get(fmtId) : undefined
  if (fmt?.numeric && /^-?\d+$/.test(s.trim())) return Number(s.trim())
  if (kind === 'boolean' && (fmtId === 'true' || fmtId === 'false')) return fmtId === 'true'
  return s
}

/** Resolve a quick template option into a concrete value. */
export function quickOptionValue(kind: CellKind, optionId: string): unknown {
  if (optionId === 'NULL') return null
  if (optionId === '__uuid__') {
    return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : '00000000-0000-4000-8000-000000000000'
  }
  if (kind === 'boolean' && (optionId === 'true' || optionId === 'false')) return optionId === 'true'
  return optionId
}
