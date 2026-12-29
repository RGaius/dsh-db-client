import type { StatementStatus } from '../shared/types.ts'

/** 每条语句的执行结果标记：成功绿色 ✓、失败红色 ✗、中断跳过灰色 – */
const STMT_OK_ICON = '<svg class="dbc-stmt-mark ok" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" opacity=".16"/><path d="M4.6 8.2l2.2 2.2 4.6-4.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const STMT_ERR_ICON = '<svg class="dbc-stmt-mark err" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" opacity=".16"/><path d="M5.3 5.3l5.4 5.4M10.7 5.3l-5.4 5.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

export function stmtMark(status: StatementStatus['status'], title: string): string {
  if (status === 'ok') return `<span class="dbc-stmt-m" title="${esc(title)}">${STMT_OK_ICON}</span>`
  if (status === 'error') return `<span class="dbc-stmt-m" title="${esc(title)}">${STMT_ERR_ICON}</span>`
  return `<span class="dbc-stmt-m skip" title="${esc(title)}">–</span>`
}

export interface GutterMark {
  markHtml: string
  spanStatus: StatementStatus['status'] | ''
}

/** 将语句状态映射到行号槽：起始行显示 ✓/✗，语句覆盖行做淡色背景标记 */
export function buildGutterMarks(lineCount: number, statuses: StatementStatus[] | undefined): GutterMark[] {
  const startMarks = new Map<number, StatementStatus>()
  const spanStatus = new Map<number, StatementStatus['status']>()
  for (const st of statuses ?? []) {
    if (st.startLine >= 1 && st.startLine <= lineCount) startMarks.set(st.startLine, st)
    for (let ln = Math.max(1, st.startLine); ln <= Math.min(lineCount, st.endLine); ln++) {
      spanStatus.set(ln, st.status)
    }
  }
  return Array.from({ length: lineCount }, (_, i) => {
    const ln = i + 1
    const st = startMarks.get(ln)
    const title = !st ? '' : st.status === 'ok'
      ? `第 ${st.index + 1} 条语句执行成功`
      : st.status === 'error'
        ? `第 ${st.index + 1} 条语句失败：${st.error?.message ?? '未知错误'}`
        : `第 ${st.index + 1} 条语句因前序失败已中断，未执行`
    return {
      markHtml: st ? stmtMark(st.status, title) : '<span class="dbc-stmt-m"></span>',
      spanStatus: spanStatus.get(ln) ?? '',
    }
  })
}

/** 语句序号 → 结果序号（跳过的语句不产生结果） */
export function resultIndexOfStatement(statuses: StatementStatus[], index: number): number {
  return statuses.slice(0, index).filter(s => s.status !== 'skipped').length
}
