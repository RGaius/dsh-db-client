import { basicSetup } from 'codemirror'
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state'
import { EditorView, GutterMarker, gutter, keymap } from '@codemirror/view'
import { defaultKeymap, historyKeymap, indentWithTab } from '@codemirror/commands'
import { autocompletion, CompletionContext, completionKeymap, type CompletionResult } from '@codemirror/autocomplete'
import { HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { MSSQL, MySQL, PLSQL, PostgreSQL, StandardSQL, sql } from '@codemirror/lang-sql'
import { tags as t } from '@lezer/highlight'
import { format as formatSql } from 'sql-formatter'
import type { StatementStatus } from '../shared/types.ts'
import type { CompletionItem } from './complete.ts'

export interface EditorOptions {
  host: HTMLElement
  value: string
  dialect: string
  activeDb: () => string
  completeAt: (args: {
    text: string
    caret: number
    dialect: string
    sql: boolean
    activeDb: string
  }) => CompletionItem[]
  statusTitle: (st: StatementStatus) => string
  stmtStatus?: StatementStatus[]
  stmtSql?: string
  onRun: (selectionOnly: boolean) => void
  onRunAll: () => void
  onChange: (value: string) => void
}

export interface EditorHandle {
  getValue(): string
  setValue(value: string): void
  getSelection(): string
  focus(): void
  setDialect(dialect: string): void
  setStmtStatus(statuses: StatementStatus[] | undefined, sql: string): void
  format(): boolean
  destroy(): void
}

const setStmt = StateEffect.define<StatementStatus[]>()

const stmtField = StateField.define<StatementStatus[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setStmt)) return e.value
    return value
  },
})

class StatementMark extends GutterMarker {
  constructor(private readonly status: StatementStatus, private readonly title: string) { super() }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = `dbc-cm-stmt ${this.status.status}`
    span.textContent = this.status.status === 'ok' ? '✓' : this.status.status === 'error' ? '✗' : '–'
    span.title = this.title
    return span
  }
}

const sqlHighlight = HighlightStyle.define([
  { tag: t.keyword, color: 'var(--dbc-accent)', fontWeight: '600' },
  { tag: t.operatorKeyword, color: 'var(--dbc-accent)' },
  { tag: t.string, color: 'var(--dbc-green)' },
  { tag: t.special(t.string), color: 'var(--dbc-amber)' },
  { tag: t.number, color: 'var(--dbc-amber)' },
  { tag: t.bool, color: 'var(--dbc-amber)' },
  { tag: t.null, color: 'var(--dbc-red)' },
  { tag: t.comment, color: 'var(--dbc-fg3)', fontStyle: 'italic' },
  { tag: t.function(t.variableName), color: 'var(--dbc-cyan)' },
  { tag: t.typeName, color: 'var(--dbc-cyan)' },
  { tag: t.variableName, color: 'var(--dbc-fg)' },
  { tag: t.propertyName, color: 'var(--dbc-fg2)' },
  { tag: t.operator, color: 'var(--dbc-fg2)' },
  { tag: t.punctuation, color: 'var(--dbc-fg3)' },
])

const cmTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--dbc-bg0)',
    color: 'var(--dbc-fg)',
    fontSize: '12.5px',
    fontFamily: 'var(--ds-font-family-code)',
  },
  '.cm-scroller': {
    fontFamily: 'var(--ds-font-family-code)',
    lineHeight: '21px',
    overflow: 'auto',
  },
  '.cm-content': { padding: '10px 0 24px 0', caretColor: 'var(--dbc-fg)' },
  '.cm-line': { padding: '0 12px 0 8px' },
  '.cm-gutters': {
    backgroundColor: 'var(--dbc-bg0)',
    color: 'var(--dbc-fg3)',
    borderRight: '1px solid var(--dbc-soft)',
    fontSize: '11px',
  },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px', padding: '0 8px 0 4px' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--dbc-accent) 7%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--dbc-accent) 9%, transparent)' },
  '.cm-selectionBackground, ::selection': { backgroundColor: 'var(--dbc-accent-soft) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--dbc-fg)' },
  '.cm-matchingBracket': {
    backgroundColor: 'var(--dbc-accent-soft)',
    outline: '1px solid var(--dbc-accent)',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--dbc-bg2)',
    border: '1px solid var(--dbc-border)',
    borderRadius: '8px',
    boxShadow: 'var(--dbc-shadow)',
    color: 'var(--dbc-fg)',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--dbc-active)',
    color: 'var(--dbc-fg)',
  },
  '.cm-tooltip-autocomplete ul li': { fontFamily: 'var(--ds-font-family-code)', fontSize: '12px' },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--dbc-bg2)', border: '1px solid var(--dbc-border)', color: 'var(--dbc-fg3)',
  },
  '.dbc-cm-stmt-gutter': { width: '20px' },
  '.dbc-cm-stmt': { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', width: '16px' },
  '.dbc-cm-stmt.ok': { color: 'var(--dbc-green)' },
  '.dbc-cm-stmt.error': { color: 'var(--dbc-red)' },
  '.dbc-cm-stmt.skipped': { color: 'var(--dbc-fg3)' },
})

function languageExtension(dialect: string) {
  if (dialect === 'PostgreSQL' || dialect === 'Kingbase' || dialect === 'openGauss') {
    return sql({ dialect: PostgreSQL, upperCaseKeywords: true })
  }
  if (dialect === 'MySQL' || dialect === 'OceanBase' || dialect === 'TiDB' || dialect === 'PolarDB' || dialect === 'TDSQL') {
    return sql({ dialect: MySQL, upperCaseKeywords: true })
  }
  if (dialect === 'SQL Server') return sql({ dialect: MSSQL, upperCaseKeywords: true })
  if (dialect === 'Oracle' || dialect === 'Dameng') return sql({ dialect: PLSQL, upperCaseKeywords: true })
  if (dialect === 'DB2') return sql({ dialect: StandardSQL, upperCaseKeywords: true })
  return sql({ upperCaseKeywords: true })
}

function formatterLanguage(dialect: string): 'postgresql' | 'mysql' | 'plsql' | 'transactsql' | 'db2' {
  if (dialect === 'PostgreSQL' || dialect === 'Kingbase' || dialect === 'openGauss') return 'postgresql'
  if (dialect === 'Oracle' || dialect === 'Dameng') return 'plsql'
  if (dialect === 'SQL Server') return 'transactsql'
  if (dialect === 'DB2') return 'db2'
  return 'mysql'
}

export function createSqlEditor(opts: EditorOptions): EditorHandle {
  let dialect = opts.dialect
  const completionSource = (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/[\w.$]+/)
    if (!word && !ctx.explicit) return null
    const isSql = dialect !== 'Redis'
    const items = opts.completeAt({
      text: ctx.state.doc.toString(),
      caret: ctx.pos,
      dialect,
      sql: isSql,
      activeDb: opts.activeDb(),
    })
    if (!items.length) return null
    return {
      from: word ? word.from : ctx.pos,
      options: items.map(it => ({
        label: it.label,
        type: it.kind === 'function' ? 'function'
          : it.kind === 'keyword' || it.kind === 'command' ? 'keyword'
            : it.kind === 'table' ? 'class'
              : it.kind === 'database' ? 'namespace' : 'variable',
        detail: it.detail,
        apply: it.insertText ?? it.label,
        boost: Math.round(it.score / 10),
      })),
      validFor: /^[\w.$]*$/,
    }
  }

  const stmtGutter = gutter({
    class: 'dbc-cm-stmt-gutter',
    lineMarker(view, line) {
      const statuses = view.state.field(stmtField)
      if (!statuses.length) return null
      const ln = view.state.doc.lineAt(line.from).number
      const st = statuses.find(s => s.startLine === ln)
      return st ? new StatementMark(st, opts.statusTitle(st)) : null
    },
    initialSpacer: () => new StatementMark({ index: 0, startLine: 1, endLine: 1, text: '', status: 'ok' }, ''),
  })

  const keyBindings = keymap.of([
    {
      key: 'Mod-Enter',
      run: () => {
        const sel = view.state.selection.main
        if (!sel.empty) opts.onRun(true)
        else opts.onRun(false)
        return true
      },
    },
    { key: 'Mod-Shift-Enter', run: () => { opts.onRunAll(); return true } },
    {
      key: 'Mod-Alt-f',
      run: () => { formatCurrent(); return true },
    },
    indentWithTab,
  ])

  const langCompartment = new Compartment()
  const state = EditorState.create({
    doc: opts.value,
    extensions: [
      basicSetup,
      langCompartment.of(languageExtension(dialect)),
      syntaxHighlighting(sqlHighlight),
      cmTheme,
      indentOnInput(),
      stmtField,
      stmtGutter,
      autocompletion({ override: [completionSource], activateOnTyping: true, maxRenderedOptions: 12 }),
      keyBindings,
      keymap.of([...completionKeymap, ...defaultKeymap, ...historyKeymap]),
      EditorView.updateListener.of(update => {
        if (update.docChanged) opts.onChange(update.state.doc.toString())
      }),
    ],
  })
  const view = new EditorView({ state, parent: opts.host })

  function formatCurrent(): boolean {
    // Redis commands are not SQL; do not run them through the MySQL formatter.
    if (dialect === 'Redis') return false
    const text = view.state.doc.toString()
    const lang = formatterLanguage(dialect)
    try {
      const formatted = formatSql(text, { language: lang, keywordCase: 'upper', tabWidth: 2 })
      view.dispatch({ changes: { from: 0, to: text.length, insert: formatted } })
      view.focus()
      return true
    } catch { return false }
  }
  if (opts.stmtStatus && opts.stmtSql === opts.value) {
    view.dispatch({ effects: setStmt.of(opts.stmtStatus) })
  }

  return {
    getValue: () => view.state.doc.toString(),
    setValue(value: string) {
      const cur = view.state.doc.toString()
      if (cur !== value) view.dispatch({ changes: { from: 0, to: cur.length, insert: value } })
    },
    getSelection: () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
    focus: () => view.focus(),
    setDialect(next: string) {
      if (next === dialect) return
      dialect = next
      view.dispatch({ effects: langCompartment.reconfigure(languageExtension(next)) })
    },
    setStmtStatus(statuses, sql) {
      const current = view.state.doc.toString()
      const next = statuses && sql === current ? statuses : []
      if (!next.length && !view.state.field(stmtField).length) return
      view.dispatch({ effects: setStmt.of(next) })
    },
    format: formatCurrent,
    destroy: () => view.destroy(),
  }
}
