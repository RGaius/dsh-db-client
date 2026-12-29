import { describe, expect, it } from 'vitest'
import { csvCell, toCsv } from '../../src/shared/csv.ts'

describe('shared CSV encoding', () => {
  it('quotes separators, quotes and line breaks per RFC 4180', () => {
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"')
    expect(csvCell('line1\r\nline2')).toBe('"line1\r\nline2"')
    expect(csvCell(null)).toBe('')
    expect(csvCell(undefined)).toBe('')
    expect(csvCell(42)).toBe('42')
  })

  it('neutralizes spreadsheet formulas for text cells only', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(csvCell('+1')).toBe("'+1")
    expect(csvCell('-1')).toBe("'-1")
    expect(csvCell('@x')).toBe("'@x")
    expect(csvCell('\tx')).toBe("'\tx")
    expect(csvCell(-1)).toBe('-1')
    expect(csvCell('=1,2')).toBe('"\'=1,2"')
  })

  it('serializes objects as JSON and dates as ISO without extra quotes', () => {
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"')
    expect(csvCell([1, 2])).toBe('"[1,2]"')
    expect(csvCell(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z')
  })

  it('toCsv writes a BOM, quoted header cells and CRLF line endings', () => {
    const out = toCsv(['id', 'note, "x"'], [[1, '中文\nline']])
    expect(out).toBe('\uFEFFid,"note, ""x"""\r\n1,"中文\nline"\r\n')
  })
})
