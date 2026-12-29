import { describe, expect, it } from 'vitest'
import { buildGutterMarks, resultIndexOfStatement, stmtMark } from '../../src/client/stmt-status.ts'
import type { StatementStatus } from '../../src/shared/types.ts'

const statuses: StatementStatus[] = [
  { index: 0, startLine: 1, endLine: 1, text: 'SELECT 1', status: 'ok' },
  { index: 1, startLine: 2, endLine: 3, text: 'FAIL HERE', status: 'error', error: { message: 'boom' } },
  { index: 2, startLine: 4, endLine: 4, text: 'SELECT 2', status: 'skipped' },
]

describe('statement status markers', () => {
  it('renders green check, red cross and skipped dash with error tooltip', () => {
    const ok = stmtMark('ok', 'ok')
    const err = stmtMark('error', 'boom')
    const skip = stmtMark('skipped', 'skipped')
    expect(ok).toContain('dbc-stmt-mark ok')
    expect(err).toContain('dbc-stmt-mark err')
    expect(err).toContain('title="boom"')
    expect(skip).toContain('dbc-stmt-m skip')
  })

  it('maps each line to start-line mark and statement span status', () => {
    const marks = buildGutterMarks(4, statuses)
    expect(marks).toHaveLength(4)
    expect(marks[0].markHtml).toContain('dbc-stmt-mark ok')
    expect(marks[0].spanStatus).toBe('ok')
    expect(marks[1].markHtml).toContain('dbc-stmt-mark err')
    expect(marks[1].markHtml).toContain('boom')
    expect(marks[2].markHtml).not.toContain('dbc-stmt-mark')
    expect(marks[2].spanStatus).toBe('error')
    expect(marks[3].markHtml).toContain('dbc-stmt-m skip')
    expect(marks[3].spanStatus).toBe('skipped')
  })

  it('clears marks when SQL is edited or undefined', () => {
    expect(buildGutterMarks(2, undefined).every(m => m.spanStatus === '' && !m.markHtml.includes('dbc-stmt-mark'))).toBe(true)
  })

  it('maps statement index to result index ignoring skipped statements', () => {
    expect(resultIndexOfStatement(statuses, 0)).toBe(0)
    expect(resultIndexOfStatement(statuses, 1)).toBe(1)
    expect(resultIndexOfStatement(statuses, 2)).toBe(2)
  })
})
