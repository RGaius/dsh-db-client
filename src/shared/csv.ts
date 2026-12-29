/**
 * CSV 序列化（服务端流式导出与浏览器端结果导出共用）。
 * 规则：
 * - null / undefined → 空单元格
 * - Date → ISO 字符串；对象/数组 → JSON 字符串（避免出现 [object Object]）
 * - 文本以 = + - @ Tab CR 开头时加前缀单引号，防止电子表格公式注入
 * - 含逗号、双引号、CR/LF 时按 RFC 4180 加引号并双写内部引号
 */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  let s: string
  if (typeof v === 'string') s = v
  else if (v instanceof Date) s = v.toISOString()
  else if (typeof v === 'object') {
    try { s = JSON.stringify(v) ?? '' } catch { s = String(v) }
  } else s = String(v)
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** 完整 CSV 文本：带 UTF-8 BOM（Excel/WPS 正确识别中文）与 CRLF 行结束符。 */
export function toCsv(header: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines = [header.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))]
  return `\uFEFF${lines.join('\r\n')}\r\n`
}
