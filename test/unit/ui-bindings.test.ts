import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { en, zh } from '../../src/shared/i18n.ts'

const src = readFileSync(new URL('../../src/client/ui.ts', import.meta.url), 'utf8')
const css = readFileSync(new URL('../../src/web/styles.css', import.meta.url), 'utf8')

describe('mount-time DOM bindings', () => {
  // Regression guard: binding a listener to an element rendered later inside #dbcMain
  // throws at mount time and prevents bootstrap() from ever loading data.
  it('only binds top-level listeners to static elements in root.innerHTML', () => {
    const start = src.indexOf('  root.innerHTML = `')
    expect(start).toBeGreaterThan(-1)
    const end = src.indexOf('`\n', start + 20)
    const shell = src.slice(start, end)
    const staticIds = new Set([...shell.matchAll(/id="([^"]+)"/g)].map(m => m[1]))
    const bindings = [...src.matchAll(/^  \$\('([^']+)'\)/gm)].map(m => m[1])
    expect(bindings.length).toBeGreaterThan(10)
    for (const id of bindings) {
      expect(staticIds.has(id), `mount-time binding to missing static element: #${id}`).toBe(true)
    }
  })

  it('keeps the concise table-data label and exposes the DDL action via i18n keys', () => {
    expect(src).toContain("t('menu.openTableData')")
    expect(zh['menu.openTableData']).toBe('打开表数据')
    expect(zh['menu.openTableData']).not.toContain('无需 SQL')
    expect(src).toContain("t('menu.viewDdl')")
    expect(zh['menu.viewDdl']).toBe('查看 DDL')
    expect(src).toContain('/table-ddl?')
  })

  it('renders the DataGrip-style table-data toolbar, sortable headers and status bar', () => {
    for (const id of [
      'dbcDRefresh', 'dbcDExport', 'dbcDFilter', 'dbcDFilterClear', 'dbcDSort', 'dbcDSortDir',
      'dbcEditAdd', 'dbcEditDel', 'dbcEditUndo', 'dbcEditSave', 'dbcDPrev', 'dbcDNext',
    ]) {
      expect(src).toContain(`id="${id}"`)
    }
    expect(src).toContain('class="dbc-dg-toolbar"')
    expect(src).toContain('class="dbc-dg-status"')
    expect(src).toContain("mode: 'data', sortCol: tab.sortCol, sortDir")
    expect(src).toContain('data-sort-col=')
    expect(src).toContain("const bar = opts?.mode === 'data' ? '' : info ? renderEditBar(info, edit) : ''")
    expect(src).toContain("'data.editable'")
    expect(src).toContain("'data.readOnly'")
    expect(zh['data.editable']).toBe('可编辑')
    expect(zh['data.readOnly']).toBe('只读')
    for (const cls of ['.dbc-dg-toolbar', '.dbc-dg-search', '.dbc-dg-sort', '.dbc-dg-act', '.dbc-dg-grid', '.dbc-dg-status']) {
      expect(css).toContain(cls)
    }
  })

  it('renders format picker + manual input for special-type inserted rows', () => {
    const html = readFileSync(new URL('../../src/web/index.html', import.meta.url), 'utf8')
    const copy = readFileSync(new URL('../../scripts/copy-web.mjs', import.meta.url), 'utf8')
    expect(src).toContain("from 'flatpickr'")
    expect(src).toContain("from 'flatpickr/dist/l10n/zh.js'")
    expect(src).toContain('renderNewRowCell(')
    expect(src).toContain('class="dbc-sc-fmt"')
    expect(src).toContain("input.className = 'dbc-sc-pop-input'")
    expect(src).toContain('openPickerPop(')
    expect(src).toContain('closePickerPop(')
    expect(src).toContain('activePicker.destroy()')
    expect(src).toContain('flatpickr(input, {')
    expect(src).toContain('inline: true')
    expect(src).toContain('pickerOptions(fmt)')
    expect(src).toContain('pickerValue(fmt, current)')
    expect(src).toContain('commitPickedDate(')
    expect(src).toContain('flashNewRowInput(')
    expect(src).toContain('data-pick=')
    expect(src).toContain('data-now=')
    expect(src).toContain('data-fmt=')
    expect(src).toContain('data-quick=')
    expect(src).toContain('DG_ICONS.calendar')
    expect(src).toContain('DG_ICONS.clock')
    expect(src).toContain('ctx.edit.cellFormats.set(')
    expect(src).toContain('normalizeCellValue(')
    expect(html).toContain('flatpickr.min.css')
    expect(copy).toContain('flatpickr/dist/flatpickr.min.css')
    for (const cls of [
      '.dbc-special-cell', '.dbc-sc-inner', '.dbc-sc-fmt', '.dbc-sc-btn', '.dbc-sc-pop',
      '.dbc-sc-pop-head', '.dbc-sc-pop-calendar', '.dbc-sc-pop-input', '.dbc-sc-flash',
      '.flatpickr-calendar', '.flatpickr-day.selected', '.flatpickr-time',
    ]) {
      expect(css).toContain(cls)
    }
    for (const key of ['cell.formatTitle', 'cell.manual', 'cell.pick', 'cell.now', 'cell.nowFilled', 'cell.picked', 'cell.closePicker', 'cell.template', 'cell.fmt.epochS', 'cell.fmt.epochMs']) {
      expect(zh[key]).toBeTruthy()
    }
  })

  it('wires CodeMirror 6, cancel/autoCommit, audit drawer and server-side CSV/count', () => {
    expect(src).toContain("from './editor.ts'")
    expect(src).toContain('createSqlEditor(')
    expect(src).toContain('id="dbcCmHost"')
    expect(src).toContain('id="dbcCancel"')
    expect(src).toContain('id="dbcAutoCommit"')
    expect(src).toContain('id="dbcFormat"')
    expect(src).toContain('id="dbcDCount"')
    expect(src).toContain('id="dbcDPageJump"')
    expect(src).toContain('id="dbcAuditOverlay"')
    expect(src).toContain('/table-data/export?')
    expect(src).toContain("'/cancel'")
    expect(src).toContain("'/audit'")
    expect(src).toContain('confirmToken')
    expect(src).toContain('dialog.closeActiveTx')
    expect(css).toContain('.dbc-cm-host')
    expect(css).toContain('.dbc-audit-dialog')
    expect(css).toContain('.dbc-dg-jump')
    for (const key of [
      'editor.cancel', 'editor.autoCommit', 'editor.format', 'data.count', 'data.totalRows',
      'audit.title', 'audit.clear', 'dialog.closeActiveTx', 'data.exportServerHint',
    ]) {
      expect(zh[key]).toBeTruthy()
      expect(en[key]).toBeTruthy()
    }
  })

  it('has no hardcoded Chinese UI copy outside comments', () => {
    const code = src
      .split('\n')
      .filter(line => !/^\s*(\/\*|\*|\/\/)/.test(line))
      .filter(line => !/\/\*.*\*\/\s*$/.test(line))
      .join('\n')
    expect(code).not.toMatch(/[一-龥]/)
  })
})
