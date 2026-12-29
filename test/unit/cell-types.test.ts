import { describe, expect, it } from 'vitest'
import {
  columnKind, convertFormat, defaultFormatFor, formatById, formatsForKind,
  nativeToFormat, normalizeCellValue, parseTemporal, pickerOptions, pickerValue, quickOptionValue, quickOptionsForKind,
} from '../../src/client/cell-types.ts'

const sample = new Date(2026, 11, 28, 18, 30, 5, 7)

describe('columnKind & formats', () => {
  it('classifies normalized types and raw numeric codes', () => {
    expect(columnKind('timestamp')).toBe('datetime')
    expect(columnKind('timestamptz')).toBe('datetime')
    expect(columnKind('datetime')).toBe('datetime')
    expect(columnKind('1114')).toBe('datetime')
    expect(columnKind('12')).toBe('datetime')
    expect(columnKind('date')).toBe('date')
    expect(columnKind('1082')).toBe('date')
    expect(columnKind('time')).toBe('time')
    expect(columnKind('timetz')).toBe('time')
    expect(columnKind('boolean')).toBe('boolean')
    expect(columnKind('jsonb')).toBe('json')
    expect(columnKind('uuid')).toBe('uuid')
    expect(columnKind('bytea')).toBe('binary')
    expect(columnKind('varchar')).toBe('text')
  })

  it('offers appropriate formats per temporal kind', () => {
    expect(formatsForKind('datetime').map(f => f.id)).toEqual(['datetime', 'datetime-ms', 'iso', 'epoch-s', 'epoch-ms'])
    expect(formatsForKind('date').map(f => f.id)).toEqual(['date', 'date-slash'])
    expect(formatsForKind('time').map(f => f.id)).toEqual(['time', 'time-min'])
    expect(formatsForKind('text')).toEqual([])
    expect(defaultFormatFor('date')).toBe('date')
    expect(formatById('epoch-s')?.numeric).toBe(true)
    expect(quickOptionsForKind('boolean').map(o => o.id)).toEqual(['true', 'false', 'NULL'])
    expect(quickOptionsForKind('json').map(o => o.id)).toEqual(['{}', '[]', 'NULL'])
  })
})

describe('temporal formatting & conversion', () => {
  it('formats all supported patterns', () => {
    expect(formatById('datetime')!.format(sample)).toBe('2026-12-28 18:30:05')
    expect(formatById('datetime-ms')!.format(sample)).toBe('2026-12-28 18:30:05.007')
    expect(formatById('date')!.format(sample)).toBe('2026-12-28')
    expect(formatById('date-slash')!.format(sample)).toBe('2026/12/28')
    expect(formatById('time')!.format(sample)).toBe('18:30:05')
    expect(formatById('time-min')!.format(sample)).toBe('18:30')
    expect(formatById('epoch-s')!.format(sample)).toBe(Math.floor(sample.getTime() / 1000))
    expect(formatById('epoch-ms')!.format(sample)).toBe(sample.getTime())
    expect(formatById('iso')!.format(sample)).toBe(sample.toISOString())
  })

  it('parses manual input and converts between formats', () => {
    expect(convertFormat('2026-12-28 18:30:05', formatById('date')!)).toBe('2026-12-28')
    expect(convertFormat('2026-12-28 18:30:05', formatById('epoch-s')!)).toBe(Math.floor(sample.getTime() / 1000))
    expect(convertFormat('2026/12/28 18:30:05', formatById('datetime')!)).toBe('2026-12-28 18:30:05')
    expect(convertFormat('18:30:05', formatById('time-min')!)).toBe('18:30')
    expect(convertFormat('not a date', formatById('date')!)).toBeNull()
    expect(parseTemporal('2026-02-30')).toBeNull()
    expect(parseTemporal('25:00:00')).toBeNull()
  })

  it('preserves exact instants for ISO strings with timezone', () => {
    const iso = sample.toISOString()
    expect(convertFormat(iso, formatById('datetime')!)).toBe('2026-12-28 18:30:05')
  })

  it('converts native picker values into the selected format', () => {
    expect(nativeToFormat('2026-12-28T18:30:05', formatById('datetime')!)).toBe('2026-12-28 18:30:05')
    expect(nativeToFormat('2026-12-28', formatById('date-slash')!)).toBe('2026/12/28')
    expect(nativeToFormat('18:30', formatById('time')!)).toBe('18:30:00')
    expect(nativeToFormat('', formatById('datetime')!)).toBe('')
  })

  it('maps formats to flatpickr options and prefills picker values', () => {
    expect(pickerOptions(formatById('datetime')!)).toMatchObject({
      enableTime: true, noCalendar: false, dateFormat: 'Y-m-d H:i:S', enableSeconds: true, time_24hr: true,
    })
    expect(pickerOptions(formatById('date')!)).toMatchObject({ enableTime: false, dateFormat: 'Y-m-d' })
    expect(pickerOptions(formatById('date-slash')!)).toMatchObject({ enableTime: false, dateFormat: 'Y/m/d' })
    expect(pickerOptions(formatById('time')!)).toMatchObject({ noCalendar: true, dateFormat: 'H:i:S', enableSeconds: true })
    expect(pickerOptions(formatById('time-min')!)).toMatchObject({ noCalendar: true, dateFormat: 'H:i', enableSeconds: false })
    expect(pickerOptions(formatById('epoch-s')!).enableTime).toBe(true)

    expect(pickerValue(formatById('datetime')!, '2026-12-28 18:30:05')).toBe('2026-12-28 18:30:05')
    expect(pickerValue(formatById('date-slash')!, '2026-12-28 18:30:05')).toBe('2026/12/28')
    expect(pickerValue(formatById('time')!, '2026-12-28 18:30:05')).toBe('18:30:05')
    expect(pickerValue(formatById('time-min')!, '18:30:05')).toBe('18:30')
    expect(pickerValue(formatById('datetime')!, null)).toBe('')
  })
})

describe('cell values & templates', () => {
  it('binds empty input as NULL and epoch formats as numbers', () => {
    expect(normalizeCellValue('datetime', '')).toBeNull()
    expect(normalizeCellValue('datetime', '   ')).toBeNull()
    expect(normalizeCellValue('datetime', '1766922600', 'epoch-s')).toBe(1766922600)
    expect(normalizeCellValue('datetime', '1766922600000', 'epoch-ms')).toBe(1766922600000)
    expect(normalizeCellValue('datetime', '2026-12-28 18:30:00', 'datetime')).toBe('2026-12-28 18:30:00')
    expect(normalizeCellValue('json', '{"a":1}')).toBe('{"a":1}')
  })

  it('resolves quick templates', () => {
    expect(quickOptionValue('boolean', 'true')).toBe(true)
    expect(quickOptionValue('boolean', 'false')).toBe(false)
    expect(quickOptionValue('json', '{}')).toBe('{}')
    expect(quickOptionValue('uuid', 'NULL')).toBeNull()
    expect(quickOptionValue('uuid', '__uuid__')).toMatch(/^[0-9a-f-]{36}$/i)
  })
})
