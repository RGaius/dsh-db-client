import { describe, expect, it } from 'vitest'
import { highlightSql } from '../../src/client/highlight.ts'

describe('SQL / Redis syntax highlighting', () => {
  it('highlights keywords, functions, numbers and strings', () => {
    const html = highlightSql("SELECT COUNT(*) FROM users WHERE age > 18 AND name = 'Bob'", 'PostgreSQL')
    expect(html).toContain('<span class="tok-kw">SELECT</span>')
    expect(html).toContain('<span class="tok-fn">COUNT</span>')
    expect(html).toContain('<span class="tok-tbl">users</span>')
    expect(html).toContain('<span class="tok-num">18</span>')
    expect(html).toContain("<span class=\"tok-str\">'Bob'</span>")
    expect(html.endsWith('\n')).toBe(true)
  })

  it('handles line and block comments plus backtick identifiers', () => {
    const html = highlightSql('-- note\nSELECT `id` /* block */ FROM t', 'MySQL')
    expect(html).toContain('<span class="tok-com">-- note</span>')
    expect(html).toContain('<span class="tok-com">/* block */</span>')
    expect(html).toContain('<span class="tok-tbl">`id`</span>')
  })

  it('highlights the first Redis command', () => {
    const html = highlightSql('HGETALL user:1', 'Redis')
    expect(html).toContain('<span class="tok-cmd">HGETALL</span>')
  })

  it('escapes HTML in source text', () => {
    const html = highlightSql("SELECT '<script>'", 'PostgreSQL')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('highlights SQL Server bracket identifiers and keeps #temp tables out of comments', () => {
    const html = highlightSql('SELECT [id] FROM [dbo].[#tmp] WHERE x = 1', 'SQL Server')
    expect(html).toContain('<span class="tok-tbl">[id]</span>')
    expect(html).toContain('<span class="tok-tbl">[dbo]</span>')
    expect(html).toContain('<span class="tok-tbl">[#tmp]</span>')
    expect(html).not.toContain('tok-com')
  })

  it('highlights Oracle keywords and functions', () => {
    const html = highlightSql('SELECT TO_CHAR(name) FROM dual FETCH FIRST 10 ROWS ONLY', 'Oracle')
    expect(html).toContain('<span class="tok-fn">TO_CHAR</span>')
    expect(html).toContain('<span class="tok-kw">FETCH</span>')
    expect(html).toContain('<span class="tok-kw">dual</span>')
  })
})
