import type {
  DataSourceConfig,
  DataSourceGroup,
  EditableInfo,
  ExecutionResult,
  MetadataNode,
  RiskAssessment,
  StatementStatus,
  TableDdlResult,
} from '../shared/types.ts'
import { highlightSql } from './highlight.ts'
import { clampEditorHeight, clampExplorerWidth, EDITOR_DEFAULT_HEIGHT, EXPLORER_DEFAULT_WIDTH } from './split.ts'
import { buildCatalogFromNodes, buildCompletions, type CompletionItem } from './complete.ts'
import { driverLogo } from '../web/logos.ts'
import { resultIndexOfStatement, stmtMark } from './stmt-status.ts'
import { createSqlEditor, type EditorHandle } from './editor.ts'
import { collectMutations, effectiveCell, emptyGridEdit, pendingCount, rowKeyValues, type GridEditState } from './grid-edit.ts'
import { createTranslator } from './i18n.ts'
import { normalizeLocale, type Locale } from '../shared/i18n.ts'
import { toCsv } from '../shared/csv.ts'
import {
  columnKind, convertFormat, defaultFormatFor, formatById, formatsForKind,
  normalizeCellValue, parseTemporal, pickerOptions, pickerValue, quickOptionValue, quickOptionsForKind,
  type CellFormat, type CellKind,
} from './cell-types.ts'
import flatpickr from 'flatpickr'
import type { Instance as FlatpickrInstance } from 'flatpickr/dist/types/instance'
import { Mandarin } from 'flatpickr/dist/l10n/zh.js'

export interface DbClientController {
  setLocale(locale: string): void
}

interface SerializableField {
  key: string
  label: string
  type: string
  section: string
  required?: boolean
  advanced?: boolean
  default?: unknown
  placeholder?: string
  note?: string
  options?: string[]
  whenField?: string
}
interface DriverInfo {
  type: string
  label: string
  category: string
  badge: string
  badgeClass: string
  description: string
  dialect: string
  defaultPort: number
  ext?: boolean
  capabilities: { sql: boolean; transaction: boolean; schemaLevel: boolean; cancel: boolean; tableData: boolean; ddl: boolean }
  fields: SerializableField[]
}
interface ConnectionView extends DataSourceConfig {
  hasPassword: boolean
  credentialResolved?: boolean
  connected?: boolean
  sessionCount?: number
}
interface Tab {
  id: string
  kind: 'console' | 'data' | 'ddl'
  connectionId: string
  name: string
  db?: string
  sql?: string
  tx?: 'none' | 'active' | 'failed'
  results?: ExecutionResult[]
  stmtStatus?: StatementStatus[]
  stmtSql?: string
  edit?: GridEditState
  messages?: Array<{ tag: string; text: string; sql?: string; detail?: string }>
  history?: Array<{ sql: string; t: string }>
  activeResult?: number
  activeResultTab?: 'result' | 'messages' | 'history'
  schema?: string
  table?: string
  page?: number
  cursor?: unknown
  cursorStack?: unknown[]
  offset?: number
  useOffset?: boolean
  totalRows?: number
  countRequested?: boolean
  pageSize?: number
  filter?: string
  sortCol?: string
  sortDir?: 'asc' | 'desc' | null
  data?: ExecutionResult
  hasMore?: boolean
  ddl?: TableDdlResult
  ddlKind?: 'table' | 'view' | 'key'
  ddlLoading?: boolean
}

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))

/** 优先渲染数据源品牌 Logo；未知 / 扩展驱动回退到文字徽章。 */
function driverIcon(type: string, badgeClass = '', badge = '', size: 'sm' | '' | 'lg' = ''): string {
  const logo = driverLogo(type, `dbc-logo${size ? ` ${size}` : ''}`)
  if (logo) return `<span class="dbc-logo-box" data-type="${esc(type.toLowerCase())}">${logo}</span>`
  return `<span class="dbc-badge ${badgeClass}">${esc(badge || type.toUpperCase())}</span>`
}

/** DataGrip 风格表数据工具栏图标（16×16，currentColor）。 */
const DG_ICONS: Record<string, string> = {
  search: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.3"/><path d="M10.3 10.3 13.6 13.6"/></svg>',
  sort: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 2.5v11M2.5 4.5l2-2 2 2M11.5 13.5v-11M9.5 11.5l2 2 2-2"/></svg>',
  refresh: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 6.8A5.4 5.4 0 1 0 13 10"/><path d="M13.4 2.9v4.1H9.3"/></svg>',
  export: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2v7.6M5.2 7.4 8 10.2l2.8-2.8M2.6 11.4v1.4a1 1 0 0 0 1 1h8.8a1 1 0 0 0 1-1v-1.4"/></svg>',
  plus: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>',
  trash: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.8 4.3h10.4M6 4.3V2.8h4v1.5M4.1 4.3l.6 8.5a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.6-8.5M6.6 7v4M9.4 7v4"/></svg>',
  undo: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 6.6h6.1a3.6 3.6 0 1 1 0 7.2H6.8"/><path d="M5.8 3.8 3 6.6l2.8 2.8"/></svg>',
  save: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.6 2.6h8.6l2.2 2.2v8.6H2.6z"/><path d="M5.2 2.6v3.8h5.6V2.6M4.8 13.4V9h6.4v4.4"/></svg>',
  calendar: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.2" width="12" height="10.5" rx="1.6"/><path d="M2 6.4h12M5.2 2v2.4M10.8 2v2.4"/><circle cx="5.4" cy="9.3" r=".7" fill="currentColor" stroke="none"/><circle cx="8" cy="9.3" r=".7" fill="currentColor" stroke="none"/><circle cx="10.6" cy="9.3" r=".7" fill="currentColor" stroke="none"/></svg>',
  clock: '<svg class="dbc-dg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.7"/><path d="M8 4.6V8l2.4 1.5"/></svg>',
}

export function mountDatabaseClient(
  root: HTMLElement,
  apiBase = '/api/dsh-db-client',
  initialLocale?: string,
): DbClientController {
  let locale: Locale = normalizeLocale(initialLocale)
  let T = createTranslator(locale)
  const t = (key: string, params?: Record<string, string | number>): string => T(key, params)
  const req = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await fetch(`${apiBase}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-DSH-Locale': locale, ...(init.headers ?? {}) },
    })
    const body = await res.json() as T & { error?: string; blocked?: boolean }
    if (!res.ok && !body.blocked) throw new Error(body.error || `HTTP ${res.status}`)
    return body
  }

  const SPLIT_STORAGE_KEY = 'dbc.editorHeight'
  const SIDE_STORAGE_KEY = 'dbc.explorerWidth'
  const STOP_ON_ERROR_KEY = 'dbc.stopOnError'
  const AUTO_COMMIT_KEY = 'dbc.autoCommit'
  let savedEditorHeight = EDITOR_DEFAULT_HEIGHT
  let savedExplorerWidth = EXPLORER_DEFAULT_WIDTH
  let savedStopOnError = true
  let savedAutoCommit = true
  try {
    const stored = Number(localStorage.getItem(SPLIT_STORAGE_KEY))
    if (Number.isFinite(stored) && stored > 0) savedEditorHeight = clampEditorHeight(stored, 10000)
    const storedSide = Number(localStorage.getItem(SIDE_STORAGE_KEY))
    if (Number.isFinite(storedSide) && storedSide > 0) savedExplorerWidth = clampExplorerWidth(storedSide, 10000)
    const storedStop = localStorage.getItem(STOP_ON_ERROR_KEY)
    if (storedStop !== null) savedStopOnError = storedStop !== '0'
    const storedAuto = localStorage.getItem(AUTO_COMMIT_KEY)
    if (storedAuto !== null) savedAutoCommit = storedAuto !== '0'
  } catch { /* ignore restricted storage */ }

  const state = {
    explorerWidth: savedExplorerWidth,
    editorHeight: savedEditorHeight,
    stopOnError: savedStopOnError,
    autoCommit: savedAutoCommit,
    runningTabId: '',
    editor: null as EditorHandle | null,
    compPrefetched: new Set<string>(),
    drivers: [] as DriverInfo[],
    groups: [] as DataSourceGroup[],
    connections: [] as ConnectionView[],
    activeGroupId: 'all',
    expanded: new Set<string>(),
    collapsedGroups: new Set<string>(),
    nodeCache: new Map<string, MetadataNode[]>(),
    tabs: [] as Tab[],
    activeTabId: '',
    cache: { stats: { hits: 0, misses: 0, forced: 0, invalidations: 0, entries: 0 }, entries: [] as Array<{ key: string; count: number; ageMs: number; hits: number; stale: boolean }> },
    config: { defaultPageSize: 100, maxRowsPerPage: 500, maxRows: 500, maxExportRows: 10000, maxOffset: 10000 },
    search: '',
    dsType: 'mysql',
    dsGroup: 'g-dev',
    advOpen: false,
    editingConnectionId: '' as string,
    selectedConnectionId: '' as string,
    pendingHighRisk: null as null | { tab: Tab; sql: string; reason: string; token: string; selectionOnly: boolean },
    ctxMenu: null as null | Array<{ label?: string; html?: string; sep?: boolean; fn?: () => void }>,
  }

  root.innerHTML = `
    <div class="dbc">
      <aside class="dbc-explorer" id="dbcExplorer" style="width:${state.explorerWidth}px">
        <div class="dbc-panel-head">
          <button class="dbc-icon" id="dbcRefreshAll" data-i18n-title="tree.refreshAll" title="${t('tree.refreshAll')}">↻</button>
        </div>
        <div class="dbc-actions">
          <button class="dbc-action primary" id="dbcAddDs" data-i18n-title="tree.addConnection" title="${t('tree.addConnection')}">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>
            <span data-i18n="dialog.newDataSource">${t('dialog.newDataSource')}</span>
          </button>
          <button class="dbc-action" id="dbcManageGroups" data-i18n-title="dialog.manageGroups" title="${t('dialog.manageGroups')}">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="5" height="4.5" rx="1"/><rect x="9" y="2.5" width="5" height="4.5" rx="1"/><rect x="2" y="9" width="5" height="4.5" rx="1"/><rect x="9" y="9" width="5" height="4.5" rx="1"/></svg>
            <span data-i18n="tree.groups">${t('tree.groups')}</span><i class="dbc-action-count" id="dbcGroupCount">0</i>
          </button>
        </div>
        <div class="dbc-tools">
          <input id="dbcSearch" data-i18n-placeholder="tree.searchPlaceholder" placeholder="${t('tree.searchPlaceholder')}">
          <div class="dbc-chips" id="dbcChips"></div>
        </div>
        <div class="dbc-tree" id="dbcTree"></div>
        <div class="dbc-foot" id="dbcCacheStat"></div>
      </aside>
      <div class="dbc-side-splitter" id="dbcSideSplitter" role="separator" aria-orientation="vertical" data-i18n-title="tree.resizeHint" title="${t('tree.resizeHint')}"></div>
      <section class="dbc-work" id="dbcWork">
        <div class="dbc-tabs" id="dbcTabs"></div>
        <div id="dbcMain" class="dbc-main"></div>
      </section>
    </div>
    <div class="dbc-overlay" id="dbcDsOverlay"><div class="dbc-modal dbc-ds-dialog">
      <div class="dbc-modal-head"><span id="dbcDsTitle" data-i18n="dialog.newDataSource">${t('dialog.newDataSource')}</span><button class="dbc-icon" data-close="dbcDsOverlay">✕</button></div>
      <div class="dbc-modal-body"><div class="dbc-driver-side">
        <input id="dbcDriverSearch" data-i18n-placeholder="dialog.searchDriver" placeholder="${t('dialog.searchDriver')}">
        <div id="dbcDriverList"></div>
      </div><div class="dbc-driver-form" id="dbcDriverForm"></div></div>
      <div class="dbc-modal-foot"><span id="dbcTestResult" class="dbc-test-result"></span>
        <button class="dbc-btn" id="dbcTestConn" data-i18n="dialog.testConnection">${t('dialog.testConnection')}</button>
        <button class="dbc-btn" data-close="dbcDsOverlay" data-i18n="common.cancel">${t('common.cancel')}</button>
        <button class="dbc-btn primary" id="dbcSaveDs" data-i18n="dialog.saveConnection">${t('dialog.saveConnection')}</button></div>
    </div></div>
    <div class="dbc-overlay" id="dbcGroupOverlay"><div class="dbc-modal dbc-group-dialog">
      <div class="dbc-modal-head"><span data-i18n="dialog.manageGroups">${t('dialog.manageGroups')}</span><button class="dbc-icon" data-close="dbcGroupOverlay">✕</button></div>
      <div class="dbc-modal-body"><div id="dbcGroupRows"></div>
        <div class="dbc-section" data-i18n="dialog.newGroup">${t('dialog.newGroup')}</div>
        <div class="dbc-group-add">
          <div class="dbc-field"><label data-i18n="dialog.groupName">${t('dialog.groupName')}</label><input id="dbcGName" data-i18n-placeholder="dialog.groupNamePlaceholder" placeholder="${t('dialog.groupNamePlaceholder')}"></div>
          <div class="dbc-field"><label data-i18n="common.envAttr">${t('common.envAttr')}</label><select id="dbcGEnv"><option value="dev">${t('env.dev')}</option><option value="staging">${t('env.staging')}</option><option value="prod">${t('env.prod')}</option><option value="custom">${t('env.custom')}</option></select></div>
          <div class="dbc-field"><label data-i18n="dialog.color">${t('dialog.color')}</label><input id="dbcGColor" type="color" value="#c792ea"></div>
          <button class="dbc-btn primary" id="dbcGAdd" data-i18n="common.add">${t('common.add')}</button>
        </div>
      </div>
      <div class="dbc-modal-foot"><button class="dbc-btn" data-close="dbcGroupOverlay" data-i18n="common.done">${t('common.done')}</button></div>
    </div></div>
    <div class="dbc-overlay" id="dbcConfirmOverlay"><div class="dbc-modal">
      <div class="dbc-modal-head"><span data-i18n="dialog.highRiskTitle">${t('dialog.highRiskTitle')}</span><button class="dbc-icon" data-close="dbcConfirmOverlay">✕</button></div>
      <div class="dbc-modal-body"><div class="dbc-warn" id="dbcConfirmWarn"></div>
        <div class="dbc-field"><label id="dbcConfirmTarget"></label></div>
        <pre class="dbc-sql-preview" id="dbcConfirmSql"></pre>
        <div id="dbcConfirmReason" style="font-size:11px;color:var(--dbc-fg3)"></div></div>
      <div class="dbc-modal-foot"><button class="dbc-btn" data-close="dbcConfirmOverlay" data-i18n="common.cancel">${t('common.cancel')}</button>
        <button class="dbc-btn danger" id="dbcConfirmExec" data-i18n="dialog.confirmExecute">${t('dialog.confirmExecute')}</button></div>
    </div></div>
    <div class="dbc-overlay" id="dbcCacheOverlay"><div class="dbc-modal">
      <div class="dbc-modal-head"><span data-i18n="cache.title">${t('cache.title')}</span><button class="dbc-icon" data-close="dbcCacheOverlay">✕</button></div>
      <div class="dbc-modal-body"><div id="dbcCacheBody"></div></div>
      <div class="dbc-modal-foot"><button class="dbc-btn" id="dbcExpireAll" data-i18n="cache.expireAll">${t('cache.expireAll')}</button>
        <button class="dbc-btn" data-close="dbcCacheOverlay" data-i18n="common.close">${t('common.close')}</button></div>
    </div></div>
    <div class="dbc-overlay" id="dbcAuditOverlay"><div class="dbc-modal dbc-audit-dialog">
      <div class="dbc-modal-head"><span data-i18n="audit.title">${t('audit.title')}</span><button class="dbc-icon" data-close="dbcAuditOverlay">✕</button></div>
      <div class="dbc-modal-body"><div id="dbcAuditBody"></div></div>
      <div class="dbc-modal-foot"><button class="dbc-btn danger" id="dbcAuditClear" data-i18n="audit.clear">${t('audit.clear')}</button>
        <button class="dbc-btn" data-close="dbcAuditOverlay" data-i18n="common.close">${t('common.close')}</button></div>
    </div></div>
    <div class="dbc-ctx" id="dbcCtx"></div>
    <div class="dbc-toast" id="dbcToast"></div>
  `

  const $ = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>(`#${id}`)!
  const toast = (msg: string) => {
    const el = $('dbcToast')
    el.textContent = msg
    el.classList.add('show')
    setTimeout(() => el.classList.remove('show'), 2600)
  }
  const driverOf = (type: string) => state.drivers.find(d => d.type === type)

  /** Resolve the effective SQL dialect for a connection (OceanBase Oracle mode reports Oracle). */
  const connectionDialect = (c?: ConnectionView, def?: DriverInfo): string => {
    if (c?.type === 'oceanbase' && String(c.options?.oceanbaseMode ?? '') === 'oracle') return 'Oracle'
    return def?.dialect ?? driverOf(c?.type ?? '')?.dialect ?? 'SQL'
  }

  /** Dialect-aware starter snippet for new console tabs. */
  const defaultConsoleSql = (c: ConnectionView, dialect: string): string => {
    if (c.type === 'redis') return 'PING'
    const header = `-- ${c.name} · ${c.database ?? ''}`
    if (dialect === 'Oracle' || dialect === 'Dameng') return `${header}\nSELECT * FROM user_tables;`
    if (dialect === 'SQL Server') return `${header}\nSELECT TOP 50 * FROM table_name;`
    if (dialect === 'DB2') return `${header}\nSELECT * FROM table_name FETCH FIRST 50 ROWS ONLY;`
    return `${header}\nSELECT * FROM table_name LIMIT 50;`
  }
  const connectionOf = (id: string) => state.connections.find(c => c.id === id)
  const groupOf = (id: string) => state.groups.find(g => g.id === id) ?? { id: 'ungrouped', name: t('common.ungrouped'), env: 'custom', color: '#707b8f', order: 999 }
  const activeTab = () => state.tabs.find(t => t.id === state.activeTabId) ?? state.tabs[0]
  let filterTimer: ReturnType<typeof setTimeout> | undefined

  async function bootstrap() {
    const [drivers, groups, connections, cfg, cache] = await Promise.all([
      req<DriverInfo[]>('/drivers'),
      req<DataSourceGroup[]>('/groups'),
      req<ConnectionView[]>('/connections'),
      req<typeof state.config>('/config'),
      req<typeof state.cache>('/cache'),
    ])
    state.drivers = drivers
    state.groups = groups
    state.connections = connections
    state.config = cfg
    state.cache = cache
    if (connections.length) {
      state.dsGroup = connections[0].groupId
      state.selectedConnectionId = connections[0].id
      await openConsole(connections[0].id)
    } else {
      renderAll()
    }
  }

  /* ---------- Tree ---------- */
  function renderChips() {
    const chips = [{ id: 'all', name: t('common.all'), color: 'var(--dbc-accent)', count: state.connections.length }]
      .concat(state.groups.map(g => ({ ...g, count: state.connections.filter(c => c.groupId === g.id).length })))
    if (state.connections.some(c => !state.groups.some(g => g.id === c.groupId))) {
      chips.push({ id: 'ungrouped', name: t('common.ungrouped'), color: '#707b8f', count: state.connections.filter(c => c.groupId === 'ungrouped').length })
    }
    $('dbcChips').innerHTML = chips.map(g =>
      `<span class="dbc-chip ${state.activeGroupId === g.id ? 'sel' : ''}" data-gid="${g.id}"><i style="background:${g.color}"></i>${esc(g.name)} <b>${g.count}</b></span>`).join('')
    $('dbcGroupCount').textContent = String(state.groups.length)
  }

  /** Compact SVG glyphs so each hierarchy level is distinguishable at a glance. */
  const NODE_ICONS: Record<string, string> = {
    database: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><ellipse cx="8" cy="4" rx="5.5" ry="2.2"/><path d="M2.5 4v8c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V4"/><path d="M2.5 8c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2"/></svg>',
    db: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><ellipse cx="8" cy="4" rx="5.5" ry="2.2"/><path d="M2.5 4v8c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V4"/><path d="M2.5 8c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2"/></svg>',
    schema: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M2 6.5h12M6.5 6.5v7"/></svg>',
    table: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M2 6.2h12M6.5 6.2v7.3M10.2 6.2v7.3M2 9.8h12"/></svg>',
    view: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z"/><circle cx="8" cy="8" r="1.8"/></svg>',
    column: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 8h6"/></svg>',
    key: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2.6 13.4 8 8 13.4 2.6 8Z"/></svg>',
  }

  /** One guide column per ancestor level, giving explicit vertical/branch tree lines. */
  function treeGuides(depth: number): string {
    return Array.from({ length: depth }, (_, i) =>
      `<span class="dbc-guide${i === depth - 1 ? ' last' : ''}" aria-hidden="true"></span>`).join('')
  }

  function renderTree() {
    renderChips()
    const q = state.search.trim().toLowerCase()
    const groups = [...state.groups].sort((a, b) => a.order - b.order)
    if (state.connections.some(c => !state.groups.some(g => g.id === c.groupId))) {
      groups.push(groupOf('ungrouped'))
    }
    let html = ''
    for (const g of groups) {
      if (state.activeGroupId !== 'all' && state.activeGroupId !== g.id) continue
      const list = state.connections.filter(c => c.groupId === g.id)
      const collapsed = state.collapsedGroups.has(g.id) && !q
      html += `<div class="dbc-tree-group ${collapsed ? 'collapsed' : ''} ${g.env === 'prod' ? 'prod' : ''}" data-gid="${g.id}">
        <span class="dbc-gcaret">▾</span><i class="dbc-gdot" style="background:${g.color}"></i>
        <span class="dbc-gname">${esc(g.name)}${g.env === 'prod' ? t('common.prodTag') : ''}</span><span class="dbc-count">${list.length}</span></div>`
      if (collapsed) continue
      for (const c of list) {
        if (q && !c.name.toLowerCase().includes(q) && !c.type.includes(q) && !(c.host ?? '').includes(q)) continue
        const key = `ds:${c.id}`, open = state.expanded.has(key) || Boolean(q)
        const def = driverOf(c.type)
        const credWarn = c.hasPassword && c.credentialResolved === false
          ? `<span style="color:var(--dbc-amber);font-size:11px" title="${t('tree.credentialWarn')}">⚠</span>` : ''
        const connDot = `<i class="dbc-conn-dot ${c.connected ? 'on' : 'off'}" title="${c.connected ? t('tree.connectedSessions', { n: c.sessionCount ?? 1 }) : t('tree.notConnected')}"></i>`
        const connAct = c.connected
          ? `<button class="dbc-conn-act" data-conn-act="disconnect" data-cid="${esc(c.id)}" title="${t('tree.disconnectHint')}">${t('tree.disconnect')}</button>`
          : `<button class="dbc-conn-act" data-conn-act="connect" data-cid="${esc(c.id)}" title="${t('tree.connectHint')}">${t('tree.connect')}</button>`
        html += `<div class="dbc-node dbc-conn ${open ? 'open' : ''}" data-nid="${key}">
          <span class="dbc-caret">▸</span>${driverIcon(c.type, def?.badgeClass ?? '', def?.badge ?? '', 'sm')}${connDot}
          <span class="dbc-label" title="${esc(c.name)} · ${esc(c.host)}">${esc(c.name)}</span>${credWarn}${connAct}</div>`
        if (open) {
          const roots = state.nodeCache.get(key)
          if (!roots) {
            html += `<div class="dbc-node loading" data-nid="loading:${c.id}">${treeGuides(1)}${t('tree.loadingMetadata')}</div>`
            void loadMetadata(c.id, [])
          } else {
            for (const n of roots) html += renderNode(c, 1, `db:${c.id}:${n.name}`, n)
          }
        }
      }
    }
    $('dbcTree').innerHTML = html || `<div class="dbc-empty">${t('tree.noMatch')}</div>`
    const s = state.cache.stats
    $('dbcCacheStat').innerHTML = `<span>${t('cache.stat', { entries: s.entries, hits: s.hits, misses: s.misses + s.forced })}</span>
      <span id="dbcAuditLink" title="${t('audit.title')}">${t('cache.auditLink')}</span>
      <span title="${t('cache.detailHint')}">${t('cache.detailLink')} ▸</span>`
    $('dbcCacheStat').style.visibility = state.connections.length ? 'visible' : 'hidden'
  }

  function renderNode(c: ConnectionView, depth: number, id: string, node: MetadataNode): string {
    const open = state.expanded.has(id)
    const leaf = node.kind === 'column' || node.kind === 'key'
    const scope = id.split(':').slice(2)
    let html = `<div class="dbc-node depth-${depth} kind-${node.kind} ${open ? 'open' : ''}" data-nid="${id}" data-cid="${c.id}" data-db="${node.name}" data-scope="${esc(scope.join(','))}" data-kind="${node.kind}">
      ${treeGuides(depth)}<span class="dbc-caret">${leaf ? '' : '▸'}</span>
      <span class="dbc-ico icon-${node.kind}">${NODE_ICONS[node.kind] ?? NODE_ICONS.table}</span>
      <span class="dbc-label">${esc(node.name)}</span>
      ${node.type ? `<span class="dbc-meta">${esc(node.type)}</span>` : ''}</div>`
    if (open) {
      const children = state.nodeCache.get(id)
      if (!children) {
        html += `<div class="dbc-node loading depth-${depth + 1}" data-nid="loading:${id}">${treeGuides(depth + 1)}${t('common.loading')}</div>`
        void loadMetadata(c.id, scope)
      } else {
        for (const ch of children) html += renderNode(c, depth + 1, `${id}:${ch.name}`, ch)
      }
    }
    return html
  }

  async function loadMetadata(connectionId: string, scope: string[], force = false) {
    const key = scope.length ? `db:${connectionId}:${scope.join(':')}` : `ds:${connectionId}`
    const q = scope.length ? `?scope=${encodeURIComponent(scope.join(','))}${force ? '&force=1' : ''}` : (force ? '?force=1' : '')
    const nodes = await req<MetadataNode[]>(`/metadata/${encodeURIComponent(connectionId)}${q}`)
    state.nodeCache.set(key, nodes)
    state.cache = await req<typeof state.cache>('/cache')
    renderTree()
  }

  async function invalidate(connectionId: string, level: 'ds' | 'db' | 'table', db?: string, table?: string) {
    const paths: string[] = []
    if (level === 'ds') {
      for (const k of [...state.nodeCache.keys()]) if (k.endsWith(`:${connectionId}`) || k.includes(`:${connectionId}:`)) paths.push(k)
    } else if (level === 'db') {
      for (const k of [...state.nodeCache.keys()]) if (k.startsWith(`db:${connectionId}:${db}`)) paths.push(k)
    } else if (db && table) {
      for (const k of [...state.nodeCache.keys()]) if (k.startsWith(`db:${connectionId}:${db}:${table}`)) paths.push(k)
    }
    paths.forEach(k => state.nodeCache.delete(k))
    state.compPrefetched.clear()
    await req('/metadata/invalidate', { method: 'POST', body: JSON.stringify({ connectionId, level, db, table }) })
    state.cache = await req<typeof state.cache>('/cache')
    renderTree()
  }

  $('dbcTree').addEventListener('click', async e => {
    const connAct = (e.target as HTMLElement).closest<HTMLElement>('[data-conn-act]')
    if (connAct) {
      e.preventDefault(); e.stopPropagation()
      await toggleConn(connAct.dataset.cid!, connAct.dataset.connAct as 'connect' | 'disconnect')
      return
    }
    const chip = (e.target as HTMLElement).closest<HTMLElement>('.dbc-chip')
    if (chip) { state.activeGroupId = chip.dataset.gid!; renderTree(); return }
    const grp = (e.target as HTMLElement).closest<HTMLElement>('.dbc-tree-group')
    if (grp) {
      const gid = grp.dataset.gid!
      state.collapsedGroups.has(gid) ? state.collapsedGroups.delete(gid) : state.collapsedGroups.add(gid)
      renderTree(); return
    }
    const node = (e.target as HTMLElement).closest<HTMLElement>('.dbc-node')
    if (!node || node.classList.contains('loading')) return
    const id = node.dataset.nid!
    const caret = (e.target as HTMLElement).closest('.dbc-caret')
    if (id.startsWith('ds:')) {
      const cid = id.slice(3)
      state.selectedConnectionId = cid
      if (caret) { state.expanded.has(id) ? state.expanded.delete(id) : state.expanded.add(id); renderTree(); return }
      state.expanded.add(id); await openConsole(cid)
      return
    }
    if (node.dataset.cid) state.selectedConnectionId = node.dataset.cid
    const kind = node.dataset.kind ?? ''
    if (caret || kind === 'database' || kind === 'schema' || kind === 'db') {
      state.expanded.has(id) ? state.expanded.delete(id) : state.expanded.add(id); renderTree(); return
    }
    if (kind === 'table' || kind === 'view') {
      const scope = (node.dataset.scope ?? '').split(',')
      await openTableData(node.dataset.cid!, scope.join(':'), scope[0], id.split(':').pop()!)
    }
  })

  $('dbcTree').addEventListener('dblclick', e => {
    const node = (e.target as HTMLElement).closest<HTMLElement>('.dbc-node')
    if (!node || !['table', 'view'].includes(node.dataset.kind ?? '')) return
    const scope = (node.dataset.scope ?? '').split(',')
    void openTableData(node.dataset.cid!, scope.join(':'), scope[0], node.dataset.nid!.split(':').pop()!)
  })

  $('dbcTree').addEventListener('contextmenu', e => {
    const grp = (e.target as HTMLElement).closest<HTMLElement>('.dbc-tree-group')
    const node = (e.target as HTMLElement).closest<HTMLElement>('.dbc-node')
    if (grp) {
      e.preventDefault()
      const gid = grp.dataset.gid!
      showCtx(e, [
        { label: t('menu.newInGroup'), fn: () => { state.dsGroup = gid; openDsDialog() } },
        { label: t('menu.onlyThisGroup'), fn: () => { state.activeGroupId = gid; renderTree() } },
        { label: t('menu.manageGroups'), fn: () => $('dbcGroupOverlay').classList.add('show') },
      ])
      return
    }
    if (!node || node.classList.contains('loading') || !node.dataset.nid) return
    e.preventDefault()
    const id = node.dataset.nid!
    const items: NonNullable<typeof state.ctxMenu> = []
    if (id.startsWith('ds:')) {
      const cid = id.slice(3)
      const isConnected = Boolean(connectionOf(cid)?.connected)
      items.push(
        isConnected
          ? { label: t('menu.disconnect'), fn: () => void toggleConn(cid, 'disconnect') }
          : { label: t('menu.connect'), fn: () => void toggleConn(cid, 'connect') },
        { label: t('menu.openConsole'), fn: () => void openConsole(cid) },
        { label: t('menu.testConnection'), fn: async () => { const r = await req<{ ok: boolean; version?: string; latencyMs: number; error?: string }>('/test-connection', { method: 'POST', body: JSON.stringify({ connectionId: cid }) }); toast(r.ok ? t('toast.connectSuccess', { version: r.version ?? '', ms: r.latencyMs }) : t('toast.connectFailed', { error: r.error ?? '' })) } },
        { label: t('menu.refreshMetadata'), fn: async () => { state.nodeCache.delete(id); await invalidate(cid, 'ds'); await loadMetadata(cid, [], true); toast(t('toast.metadataRefreshed')) } },
        { sep: true },
        { label: t('menu.editConnection'), fn: () => openDsDialog(connectionOf(cid)) },
        ...state.groups.filter(g => g.id !== connectionOf(cid)?.groupId).map(g => ({ label: t('menu.moveTo', { name: g.name }), fn: async () => { await req(`/connections/${cid}`, { method: 'PATCH', body: JSON.stringify({ groupId: g.id }) }); await refreshConnections(); toast(t('toast.movedTo', { name: g.name })) } })),
      )
    } else if (node.dataset.kind === 'table' || node.dataset.kind === 'view') {
      const cid = node.dataset.cid!, scope = (node.dataset.scope ?? '').split(','), db = scope[0]
      const table = node.dataset.db ?? id.split(':').pop()!
      const nodeKind = node.dataset.kind as 'table' | 'view'
      items.push(
        { label: t('menu.openTableData'), fn: () => void openTableData(cid, scope.join(':'), db, table) },
        { label: t('menu.viewDdl'), fn: () => void openTableDdl(cid, db, table, nodeKind) },
        { label: t('menu.queryInConsole'), fn: async () => { const ct = await openConsole(cid, db); ct.sql = `SELECT * FROM ${table} LIMIT 50;`; renderMain() } },
        { sep: true },
        { label: t('menu.refreshTableMetadata'), fn: async () => { await invalidate(cid, 'table', db, table); toast(t('toast.tableMetaRefreshed', { table })) } },
      )
    } else if (node.dataset.kind === 'key') {
      const cid = node.dataset.cid!, db = (node.dataset.scope ?? '').split(',')[0]
      const key = node.dataset.db ?? id.split(':').pop()!
      items.push(
        { label: t('menu.viewKeyStructure'), fn: () => void openTableDdl(cid, db, key, 'key') },
        { label: t('menu.queryInConsole'), fn: async () => { const ct = await openConsole(cid, db); ct.sql = `GET ${key}`; renderMain() } },
      )
    } else if (node.dataset.kind === 'database' || node.dataset.kind === 'schema' || node.dataset.kind === 'db') {
      const cid = node.dataset.cid!, db = (node.dataset.scope ?? '').split(',')[0]
      items.push(
        { label: t('menu.refreshDbMetadata'), fn: async () => { state.nodeCache.delete(`db:${cid}:${db}`); await invalidate(cid, 'db', db); await loadMetadata(cid, [db], true); toast(t('toast.dbMetaRefreshed', { db })) } },
        { label: t('menu.openConsole'), fn: () => void openConsole(cid, db) },
      )
    } else return
    showCtx(e, items)
  })

  function showCtx(e: MouseEvent, items: NonNullable<typeof state.ctxMenu>) {
    state.ctxMenu = items
    const el = $('dbcCtx')
    el.innerHTML = items.map((it, i) => it.sep ? '<div class="dbc-ctx-sep"></div>' : `<div class="dbc-ctx-item" data-i="${i}">${it.html ?? esc(it.label)}</div>`).join('')
    el.style.left = Math.max(8, Math.min(e.clientX, innerWidth - 240)) + 'px'
    el.style.top = Math.max(8, Math.min(e.clientY, innerHeight - items.length * 28 - 24)) + 'px'
    el.classList.add('show')
  }
  $('dbcCtx').addEventListener('click', e => {
    const it = (e.target as HTMLElement).closest<HTMLElement>('.dbc-ctx-item')
    if (it && state.ctxMenu) state.ctxMenu[+it.dataset.i!]?.fn?.()
    $('dbcCtx').classList.remove('show')
  })
  document.addEventListener('click', e => {
    if (!(e.target as HTMLElement).closest('#dbcCtx')) $('dbcCtx').classList.remove('show')
  })

  /* ---------- Tabs ---------- */
  function consoleTabName(connectionId: string, exceptTabId?: string): string {
    const base = connectionOf(connectionId)?.name ?? t('common.unnamed')
    const used = new Set(state.tabs
      .filter(x => x.kind === 'console' && x.id !== exceptTabId)
      .map(x => x.name))
    if (!used.has(base)) return base
    let n = 2
    while (used.has(`${base} #${n}`)) n++
    return `${base} #${n}`
  }

  function renderTabs() {
    const bar = $('dbcTabs')
    bar.style.display = state.tabs.length ? '' : 'none'
    bar.innerHTML = state.tabs.map(tab => {
      const c = connectionOf(tab.connectionId)
      const def = driverOf(c?.type ?? '')
      return `<div class="dbc-tab ${tab.id === state.activeTabId ? 'active' : ''}" data-tid="${tab.id}">
        ${tab.kind === 'console' ? driverIcon(c?.type ?? '', def?.badgeClass ?? '', def?.badge ?? '', 'sm')
          : `<span class="dbc-badge ${def?.badgeClass ?? ''}">${tab.kind === 'data' ? '▤' : '≡'}</span>`}
        <span class="dbc-tab-name" title="${esc(tab.name)}${tab.kind === 'console' && c ? ` · ${esc(c.host)}` : ''}">${esc(tab.name)}${tab.kind === 'data' ? t('tab.dataSuffix') : tab.kind === 'ddl' ? t('tab.ddlSuffix') : ''}</span>
        ${tab.tx === 'active' ? '<span class="dbc-tx-dot"></span>' : ''}
        ${tab.kind === 'console' ? `<span class="dbc-tab-switch" data-switch-tid="${tab.id}" title="${t('tab.selectDataSource')}">▾</span>` : ''}
        <span class="dbc-tab-close" data-close-tid="${tab.id}">×</span></div>`
    }).join('') + `<div class="dbc-add-tab" id="dbcAddTab" title="${t('tab.addHint')}">＋</div>`
  }

  async function openConsole(connectionId: string, db?: string, opts?: { reuse?: boolean }): Promise<Tab> {
    if (opts?.reuse !== false) {
      const existed = state.tabs.find(t => t.kind === 'console' && t.connectionId === connectionId && t.db === (db ?? connectionOf(connectionId)?.database))
      if (existed) { state.activeTabId = existed.id; renderAll(); return existed }
    }
    const c = connectionOf(connectionId)!
    const connDb = db ?? c.database ?? ''
    const tab: Tab = {
      id: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      kind: 'console', connectionId, name: consoleTabName(connectionId), db: connDb,
      sql: defaultConsoleSql(c, connectionDialect(c)),
      tx: 'none', results: [], messages: [], history: [], activeResult: 0, activeResultTab: 'result',
    }
    state.tabs.push(tab)
    state.activeTabId = tab.id
    await req('/session/open', { method: 'POST', body: JSON.stringify({ consoleId: tab.id, connectionId }) }).catch(() => {})
    await syncConnectionStates()
    renderAll()
    return tab
  }

  async function switchTabConnection(tabId: string, connectionId: string) {
    const tab = state.tabs.find(t => t.id === tabId)
    if (!tab || tab.kind !== 'console') return
    if (tab.connectionId === connectionId) return
    if (tab.tx === 'active') { toast(t('toast.activeTxSwitch')); return }
    const c = connectionOf(connectionId)
    if (!c) { toast(t('err.connectionNotFound', { id: connectionId })); return }
    try {
      await req('/session/close', { method: 'POST', body: JSON.stringify({ consoleId: tab.id }) })
      await req('/session/open', { method: 'POST', body: JSON.stringify({ consoleId: tab.id, connectionId }) })
      tab.connectionId = connectionId
      state.selectedConnectionId = connectionId
      tab.name = consoleTabName(connectionId, tab.id)
      tab.db = c.database ?? ''
      tab.results = []
      tab.stmtStatus = undefined
      tab.stmtSql = undefined
      tab.messages = []
      tab.activeResult = 0
      tab.tx = 'none'
      await syncConnectionStates()
      renderAll()
      toast(t('toast.switchedTo', { name: c.name }))
    } catch (err) {
      toast(t('toast.switchFailed', { error: (err as Error).message }))
    }
  }

  /* ---------- Current datasource & inline datasource menu ---------- */
  function currentDataSource(): { connectionId: string; db?: string } | undefined {
    const tab = activeTab()
    const c = connectionOf(state.selectedConnectionId) ?? (tab ? connectionOf(tab.connectionId) : undefined)
    if (c) return { connectionId: c.id, db: tab?.connectionId === c.id ? (tab.db ?? c.database) : c.database }
    const first = state.connections[0]
    return first ? { connectionId: first.id, db: first.database } : undefined
  }

  async function newTabFromCurrent(connectionId?: string, db?: string): Promise<void> {
    const cur = connectionId ? { connectionId, db } : currentDataSource()
    if (!cur) { openDsDialog(); return }
    await openConsole(cur.connectionId, cur.db, { reuse: false })
  }

  function showConnectionMenu(e: MouseEvent, opts?: { tabId?: string; createNew?: boolean }) {
    const cur = opts?.tabId ? state.tabs.find(t => t.id === opts.tabId) : undefined
    const currentCid = cur?.connectionId ?? currentDataSource()?.connectionId
    const ordered = [
      ...state.groups.map(g => g.id),
      'ungrouped',
    ]
    const items: NonNullable<typeof state.ctxMenu> = []
    for (const gid of ordered) {
      const list = state.connections.filter(c => (c.groupId ?? 'ungrouped') === gid)
      for (const c of list) {
        const def = driverOf(c.type)
        const isCur = c.id === currentCid
        items.push({
          label: c.name,
          html: `<span style="width:12px;flex:none;text-align:center">${isCur ? '✓' : ''}</span>${driverIcon(c.type, def?.badgeClass ?? '', def?.badge ?? '', 'sm')}<span>${esc(c.name)}</span><span class="dbc-muted">${esc(c.database ?? '')}</span>`,
          fn: () => {
            if (opts?.createNew) void openConsole(c.id, c.database, { reuse: false })
            else if (opts?.tabId) void switchTabConnection(opts.tabId, c.id)
          },
        })
      }
    }
    if (!items.length) items.push({ label: t('menu.newDataSource'), fn: () => openDsDialog() })
    showCtx(e, items)
  }

  async function openTableData(connectionId: string, schema: string, db: string, table: string): Promise<Tab> {
    const existed = state.tabs.find(t => t.kind === 'data' && t.connectionId === connectionId && t.schema === db && t.table === table)
    if (existed) { state.activeTabId = existed.id; renderAll(); return existed }
    const tab: Tab = {
      id: `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      kind: 'data', connectionId, name: table, schema: db, db, table,
      page: 1, pageSize: state.config.defaultPageSize, cursor: undefined, cursorStack: [], filter: '', sortCol: '', sortDir: null,
    }
    state.tabs.push(tab)
    state.activeTabId = tab.id
    await loadTableData(tab)
    renderAll()
    void schema
    return tab
  }

  async function loadTableData(tab: Tab) {
    const p = new URLSearchParams({
      consoleId: tab.id, connectionId: tab.connectionId,
      schema: tab.schema ?? '', table: tab.table ?? '',
      limit: String(tab.pageSize ?? state.config.defaultPageSize),
    })
    if (tab.cursor !== undefined && tab.cursor !== null) p.set('cursor', JSON.stringify(tab.cursor))
    if (tab.useOffset && tab.offset !== undefined) p.set('offset', String(tab.offset))
    if (tab.countRequested || tab.totalRows !== undefined) p.set('count', '1')
    if (tab.filter) p.set('search', tab.filter)
    if (tab.sortCol && tab.sortDir) p.set('orderBy', `${tab.sortCol}:${tab.sortDir}`)
    tab.data = await req<ExecutionResult>(`/table-data?${p}`)
    tab.hasMore = Boolean(tab.data.hasMore)
    if (tab.data.totalRows !== undefined) tab.totalRows = tab.data.totalRows
  }

  /** 筛选 / 排序 / 刷新共用：回到第一页并重新拉取。 */
  async function applyDataQuery(tab: Tab) {
    tab.cursor = undefined
    tab.cursorStack = []
    tab.useOffset = false
    tab.offset = undefined
    tab.countRequested = false
    tab.totalRows = undefined
    tab.page = 1
    await loadTableData(tab)
    renderMain()
  }

  async function openTableDdl(connectionId: string, schema: string, name: string, kind: 'table' | 'view' | 'key'): Promise<Tab> {
    const existed = state.tabs.find(t => t.kind === 'ddl' && t.connectionId === connectionId && t.schema === schema && t.table === name)
    if (existed) {
      state.activeTabId = existed.id
      await loadTableDdl(existed)
      renderAll()
      return existed
    }
    const tab: Tab = {
      id: `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      kind: 'ddl', connectionId, name, schema, db: schema, table: name, ddlKind: kind, ddlLoading: true,
    }
    state.tabs.push(tab)
    state.activeTabId = tab.id
    renderAll()
    await loadTableDdl(tab)
    renderAll()
    return tab
  }

  async function loadTableDdl(tab: Tab) {
    tab.ddlLoading = true
    try {
      const p = new URLSearchParams({
        connectionId: tab.connectionId, schema: tab.schema ?? '',
        table: tab.table ?? '', kind: tab.ddlKind ?? 'table',
      })
      tab.ddl = await req<TableDdlResult>(`/table-ddl?${p}`)
    } catch (err) {
      tab.ddl = {
        ddl: '', kind: tab.ddlKind ?? 'table',
        dialect: driverOf(connectionOf(tab.connectionId)?.type ?? '')?.dialect ?? '',
        durationMs: 0, error: { message: (err as Error).message },
      }
    } finally {
      tab.ddlLoading = false
    }
  }

  $('dbcTabs').addEventListener('click', async e => {
    const cl = (e.target as HTMLElement).closest<HTMLElement>('[data-close-tid]')
    if (cl) {
      e.stopPropagation()
      const tid = cl.dataset.closeTid!
      const closing = state.tabs.find(t => t.id === tid)
      if (closing?.tx === 'active' && !confirm(t('dialog.closeActiveTx', { name: closing.name }))) return
      await req('/session/close', { method: 'POST', body: JSON.stringify({ consoleId: tid }) }).catch(() => {})
      state.tabs = state.tabs.filter(t => t.id !== tid)
      if (!state.tabs.length && state.connections.length) await openConsole(state.connections[0].id)
      else { if (state.activeTabId === tid) state.activeTabId = state.tabs[0]?.id ?? ''; renderAll() }
      return
    }
    const sw = (e.target as HTMLElement).closest<HTMLElement>('[data-switch-tid]')
    if (sw) {
      e.stopPropagation()
      const tid = sw.dataset.switchTid!
      state.activeTabId = tid
      renderAll()
      showConnectionMenu(e, { tabId: tid })
      return
    }
    if ((e.target as HTMLElement).closest('#dbcAddTab')) {
      await newTabFromCurrent()
      return
    }
    const tab = (e.target as HTMLElement).closest<HTMLElement>('.dbc-tab')
    if (tab) { state.activeTabId = tab.dataset.tid!; renderAll() }
  })

  $('dbcTabs').addEventListener('contextmenu', e => {
    const tab = (e.target as HTMLElement).closest<HTMLElement>('.dbc-tab')
    if (!tab) return
    e.preventDefault()
    const cur = state.tabs.find(t => t.id === tab.dataset.tid)
    if (!cur) return
    state.activeTabId = cur.id
    renderAll()
    if (cur.kind === 'console') {
      showConnectionMenu(e, { tabId: cur.id })
      return
    }
    showCtx(e, [
      { label: t('menu.newQueryTabCurrent'), fn: () => void newTabFromCurrent() },
      { label: t('menu.newQueryTabSelect'), fn: () => showConnectionMenu(e, { createNew: true }) },
    ])
  })

  /* ---------- Main console / table data ---------- */
  function renderMain() {
    closePickerPop()
    const tab = activeTab()
    if (!tab) {
      $('dbcMain').innerHTML = `
        <div class="dbc-hero">
          <div class="dbc-hero-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/><path d="M4 11.5v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>
          </div>
          <div class="dbc-hero-title" data-i18n="empty.createDataSource">${t('empty.createDataSource')}</div>
          <div class="dbc-hero-sub" data-i18n="empty.heroHint">${t('empty.heroHint')}</div>
          <button class="dbc-btn accent" id="dbcEmptyCta" data-i18n="dialog.newDataSource">${t('dialog.newDataSource')}</button>
        </div>`
      $('dbcEmptyCta').onclick = () => openDsDialog()
      return
    }
    const c = connectionOf(tab.connectionId)
    if (tab.kind === 'data') {
      const d = tab.data
      const edit = syncTabEdit(tab, d)
      const info = d?.editable
      const def = driverOf(c?.type ?? '')
      const pending = pendingCount(edit)
      const sel = edit?.selected.size ?? 0
      const sortDir = tab.sortDir
      const curPage = tab.page ?? 1
      const pageSize = tab.pageSize ?? state.config.defaultPageSize
      $('dbcMain').innerHTML = `
        <div class="dbc-dg-toolbar">
          <div class="dbc-dg-identity">
            ${driverIcon(c?.type ?? '', def?.badgeClass ?? '', def?.badge ?? '', 'sm')}
            <span class="dbc-dg-table" title="${esc(tab.schema ? `${tab.schema}.${tab.table}` : tab.table ?? '')}">${esc(tab.table ?? '')}</span>
            ${tab.schema ? `<span class="dbc-dg-schema">${esc(tab.schema)}</span>` : ''}
            <span class="dbc-dg-flag${info ? ' editable' : ''}">${t(info ? 'data.editable' : 'data.readOnly')}</span>
          </div>
          <span class="dbc-dg-sep"></span>
          <div class="dbc-dg-search">
            ${DG_ICONS.search}
            <input id="dbcDFilter" value="${esc(tab.filter ?? '')}" placeholder="${t('data.filterPlaceholder')}" data-i18n-placeholder="data.filterPlaceholder">
            ${tab.filter ? `<button class="dbc-dg-clear" id="dbcDFilterClear" title="${t('data.clearFilter')}">×</button>` : ''}
          </div>
          <div class="dbc-dg-sort">
            ${DG_ICONS.sort}
            <select id="dbcDSort" title="${t('data.sortBy', { col: tab.sortCol ?? '' })}">
              <option value="">${t('data.noSort')}</option>
              ${(d?.columns ?? []).map(([n]) => `<option value="${esc(n)}" ${tab.sortCol === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}
            </select>
            <button class="dbc-dg-dir" id="dbcDSortDir" title="${t(sortDir === 'desc' ? 'data.sortAsc' : 'data.sortDesc')}" ${tab.sortCol ? '' : 'disabled'}>${sortDir === 'desc' ? '▼' : '▲'}</button>
          </div>
          <div class="dbc-dg-spacer"></div>
          <div class="dbc-dg-actions">
            <button class="dbc-dg-act" id="dbcDRefresh" title="${t('data.refreshHint')}">${DG_ICONS.refresh}<span data-i18n="common.refresh">${t('common.refresh')}</span></button>
            <button class="dbc-dg-act" id="dbcDCount" title="${t('data.count')}">Σ<span>${t('data.count')}</span></button>
            <button class="dbc-dg-act" id="dbcDExport" title="${esc(t('data.exportServerHint', { n: state.config.maxExportRows }))}" ${d?.columns?.length ? '' : 'disabled'}>${DG_ICONS.export}<span data-i18n="common.exportCsv">${t('common.exportCsv')}</span></button>
            ${info ? `
            <span class="dbc-dg-sep"></span>
            <button class="dbc-dg-act" id="dbcEditAdd" title="${t('grid.addRow')}">${DG_ICONS.plus}<span data-i18n="grid.addRow">${t('grid.addRow')}</span></button>
            <button class="dbc-dg-act" id="dbcEditDel" title="${t('grid.deleteSelected')}" ${sel ? '' : 'disabled'}>${DG_ICONS.trash}<span data-i18n="grid.deleteSelected">${t('grid.deleteSelected')}</span>${sel ? `<i class="dbc-dg-count">${sel}</i>` : ''}</button>
            <button class="dbc-dg-act" id="dbcEditUndo" title="${t('common.undo')}" ${pending ? '' : 'disabled'}>${DG_ICONS.undo}<span data-i18n="common.undo">${t('common.undo')}</span></button>
            <button class="dbc-dg-act${pending ? ' primary' : ''}" id="dbcEditSave" title="${t('grid.saveChanges')}" ${pending ? '' : 'disabled'}>${DG_ICONS.save}<span data-i18n="grid.saveChanges">${t('grid.saveChanges')}</span>${pending ? `<i class="dbc-dg-count">${pending}</i>` : ''}</button>` : ''}
          </div>
        </div>
        <div class="dbc-result-body dbc-dg-body">${renderGrid(d, edit, { mode: 'data', sortCol: tab.sortCol, sortDir })}</div>
        <div class="dbc-dg-status">
          <span class="dbc-dg-db">${driverIcon(c?.type ?? '', def?.badgeClass ?? '', def?.badge ?? '', 'sm')}${esc(c?.name ?? '')}${tab.db ? ` · ${esc(tab.db)}` : ''}</span>
          <span class="dbc-dg-sep"></span>
          <span>${t('data.status', { rows: d?.rows?.length ?? 0, cols: d?.columns?.length ?? 0, page: curPage })}</span>
          ${tab.totalRows !== undefined ? `<span class="dbc-dg-sep"></span><span>${t('data.totalRows', { n: tab.totalRows })}</span>` : ''}
          <span class="dbc-dg-sep"></span>
          <span class="dbc-dg-hint" title="${esc(t('data.pageSizeHint', { n: pageSize }))}">${t('data.pageSizeHint', { n: pageSize })}${tab.hasMore ? t('data.hasMore') : ''}</span>
          ${tab.sortCol ? `<span class="dbc-dg-orderby">${esc(t('data.orderBy', { col: tab.sortCol, dir: (sortDir === 'desc' ? t('data.sortDesc') : t('data.sortAsc')).toUpperCase() }))}</span>` : ''}
          <span class="dbc-dg-edit-hint" title="${esc(info ? t('grid.editableHint', { schema: info.schema, table: info.table, pks: info.primaryKeys.join(', ') }) : t('data.readOnlyHint'))}">${esc(info ? t('data.editHint', { pks: info.primaryKeys.join(', ') }) : t('data.readOnlyHint'))}</span>
          ${tab.totalRows !== undefined ? `<span class="dbc-dg-jump"><span>${t('data.jumpPage')}</span><input id="dbcDPageJump" type="number" min="1" max="${Math.max(1, Math.ceil(tab.totalRows / pageSize))}" value="${curPage}"><button class="dbc-dg-page-btn" id="dbcDPageGo" title="${t('data.jumpGo')}">${t('data.jumpGo')}</button></span>` : ''}
          <div class="dbc-dg-pager">
            <button class="dbc-dg-page-btn" id="dbcDPrev" title="${t('data.prevPage')}" ${curPage <= 1 && !(tab.cursorStack?.length) ? 'disabled' : ''}>‹</button>
            <span>${t('common.page', { n: curPage })}</span>
            <button class="dbc-dg-page-btn" id="dbcDNext" title="${t('data.nextPage')}" ${tab.hasMore ? '' : 'disabled'}>›</button>
          </div>
          <span class="dbc-dg-ms">${d?.durationMs ?? 0} ${t('common.ms')}</span>
        </div>`
      return
    }

    if (tab.kind === 'ddl') {
      const def = driverOf(c?.type ?? '')
      const result = tab.ddl
      const ddlText = result?.ddl ?? ''
      const dialect = result?.dialect ?? def?.dialect ?? 'SQL'
      const kindLabel = result?.kind === 'view' ? t('ddl.kind.view') : result?.kind === 'key' ? t('ddl.kind.key') : t('ddl.kind.table')
      const lines = ddlText ? ddlText.replace(/\n$/, '').split('\n').length : 0
      const body = tab.ddlLoading
        ? `<div class="dbc-empty">${t('ddl.loading')}</div>`
        : result?.error
          ? `<div class="dbc-empty" style="color:var(--dbc-red)">${t('ddl.loadFailed', { error: esc(result.error.message) })}</div>`
          : ddlText
            ? `<div class="dbc-ddl-gutter" aria-hidden="true">${Array.from({ length: lines }, (_, i) => `<div>${i + 1}</div>`).join('')}</div>
               <pre class="dbc-ddl-code">${highlightSql(ddlText.replace(/\n$/, ''), dialect)}</pre>`
            : `<div class="dbc-empty">${t('ddl.empty')}</div>`
      $('dbcMain').innerHTML = `
        <div class="dbc-data-bar">
          <b>≡ ${esc(tab.table)}</b>
          <span class="dbc-muted">${kindLabel} · ${esc(tab.schema ?? '')} · ${esc(c?.name ?? '')} · ${esc(dialect)}</span>
          <div style="flex:1"></div>
          <button class="dbc-btn sm" id="dbcDDLRefresh" ${tab.ddlLoading ? 'disabled' : ''}>${t('ddl.refresh')}</button>
          <button class="dbc-btn sm" id="dbcDDLCopy" ${ddlText ? '' : 'disabled'}>${t('ddl.copy')}</button>
        </div>
        <div class="dbc-ddl-body">${body}</div>
        <div class="dbc-status"><span>${t('ddl.status', { lines, chars: ddlText.length, dialect: esc(dialect) })}</span><span>${result?.durationMs ?? 0} ${t('common.ms')}</span></div>`
      return
    }

    const def = driverOf(c?.type ?? '')
    const noTx = !def?.capabilities.transaction
    const running = state.runningTabId === tab.id
    $('dbcMain').innerHTML = `
      <div class="dbc-toolbar">
        <button class="dbc-btn accent" id="dbcRun" ${running ? 'disabled' : ''}>${t('editor.run')}</button>
        <button class="dbc-btn sm danger" id="dbcCancel" ${running ? '' : 'disabled'}>${t('editor.cancel')}</button>
        <label class="dbc-stop-toggle" title="${t('editor.stopOnErrorHint')}"><input type="checkbox" id="dbcStopOnError" ${state.stopOnError ? 'checked' : ''}>${t('editor.stopOnError')}</label>
        <label class="dbc-stop-toggle" title="${t('editor.autoCommit')}"><input type="checkbox" id="dbcAutoCommit" ${state.autoCommit ? 'checked' : ''}>${t('editor.autoCommit')}</label>
        <button class="dbc-btn sm" id="dbcFormat" title="${esc(t('editor.format'))}">${t('editor.format')}</button>
        <button class="dbc-btn sm" id="dbcBegin" ${noTx || tab.tx === 'active' ? 'disabled' : ''}>BEGIN</button>
        <button class="dbc-btn sm" id="dbcCommit" ${noTx || tab.tx !== 'active' ? 'disabled' : ''}>COMMIT</button>
        <button class="dbc-btn sm danger" id="dbcRollback" ${noTx || tab.tx !== 'active' ? 'disabled' : ''}>ROLLBACK</button>
        <span class="dbc-muted">${noTx ? `${def?.label ?? ''} · ${t('editor.noTx')}` : tab.tx === 'active' ? t('editor.txActive') : t('editor.txNone')}</span>
        <div style="flex:1"></div>
        <div class="dbc-conn-picker">
          ${driverIcon(c?.type ?? '', def?.badgeClass ?? '', def?.badge ?? '', 'sm')}
          <select id="dbcConnSwitch" title="${t('editor.connSwitchHint')}">
            ${state.connections.map(x => `<option value="${esc(x.id)}" ${x.id === tab.connectionId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
          </select>
        </div>
        <span class="dbc-muted">${connectionDialect(c, def)} · ${esc(tab.db ?? '')}</span>
      </div>
      <div class="dbc-editor-wrap" id="dbcEditorWrap" style="height:${clampEditorHeight(state.editorHeight, $('dbcMain').getBoundingClientRect().height || 1000)}px">
        <div id="dbcCmHost" class="dbc-cm-host"></div>
      </div>
      <div class="dbc-splitter" id="dbcSplitter" role="separator" aria-orientation="horizontal" title="${t('editor.resizeHint')}"></div>
      <div class="dbc-result-tabs">
        ${(['result', 'messages', 'history'] as const).map(k => `<span class="dbc-rtab ${tab.activeResultTab === k ? 'active' : ''}" data-rtab="${k}">${{ result: t('result.tab.result'), messages: t('result.tab.messages'), history: t('result.tab.history') }[k]}</span>`).join('')}
        <div style="flex:1"></div><button class="dbc-btn sm" id="dbcExport">${t('common.exportCsv')}</button>
      </div>
      <div class="dbc-result-body">${renderConsoleBody(tab)}</div>
      <div class="dbc-status"><span>${esc(c?.name ?? '')} @ ${esc(c?.host ?? '')}</span><span id="dbcStRows"></span></div>`
    state.editor?.destroy()
    state.editor = createSqlEditor({
      host: $('dbcCmHost'),
      value: tab.sql ?? '',
      dialect: connectionDialect(c, def),
      activeDb: () => tab.db ?? c?.database ?? '',
      completeAt: args => buildCompletions({
        ...args,
        catalog: buildCatalogFromNodes(state.nodeCache, tab.connectionId),
        limit: 12,
      }),
      statusTitle: st => st.status === 'ok'
        ? `${t('stmt.index', { n: st.index + 1 })} ${t('stmt.ok')}`
        : st.status === 'error'
          ? `${t('stmt.index', { n: st.index + 1 })} ${t('stmt.error')}：${st.error?.message ?? ''}`
          : `${t('stmt.index', { n: st.index + 1 })} ${t('stmt.skipped')}`,
      stmtStatus: tab.stmtStatus,
      stmtSql: tab.stmtSql,
      onRun: selectionOnly => void runQuery(undefined, selectionOnly),
      onRunAll: () => void runQuery(),
      onChange: value => {
        if (activeTab()?.id !== tab.id) return
        tab.sql = value
        tab.stmtStatus = undefined
        state.editor?.setStmtStatus(undefined, '')
        prefetchMetadata(tab)
      },
    })
  }

  function syncEditor() {
    const tab = activeTab()
    if (tab?.kind !== 'console') return
    state.editor?.setStmtStatus(tab.stmtSql === tab.sql ? tab.stmtStatus : undefined, tab.stmtSql ?? '')
  }

  /* ---------- Draggable splitter for the left explorer ---------- */
  function setExplorerWidth(px: number) {
    const explorer = root.querySelector<HTMLElement>('#dbcExplorer')
    const container = root.querySelector<HTMLElement>('.dbc')
    if (!explorer || !container) return
    const next = clampExplorerWidth(px, container.getBoundingClientRect().width)
    state.explorerWidth = next
    explorer.style.width = `${next}px`
  }

  function persistExplorerWidth() {
    try { localStorage.setItem(SIDE_STORAGE_KEY, String(state.explorerWidth)) } catch { /* ignore restricted storage */ }
  }

  $('dbcSideSplitter').addEventListener('pointerdown', e => {
    if (e.button !== 0) return
    const explorer = root.querySelector<HTMLElement>('#dbcExplorer')
    if (!explorer) return
    e.preventDefault()
    const splitter = e.currentTarget as HTMLElement
    const startX = e.clientX
    const startWidth = explorer.getBoundingClientRect().width
    splitter.classList.add('dragging')
    document.body.classList.add('dbc-resizing-x')
    try { splitter.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    const onMove = (ev: PointerEvent) => setExplorerWidth(startWidth + (ev.clientX - startX))
    const onUp = () => {
      splitter.classList.remove('dragging')
      document.body.classList.remove('dbc-resizing-x')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      persistExplorerWidth()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  })

  $('dbcSideSplitter').addEventListener('dblclick', () => {
    setExplorerWidth(EXPLORER_DEFAULT_WIDTH)
    persistExplorerWidth()
  })

  /* ---------- Draggable splitter between SQL editor and bottom result panel ---------- */
  function setEditorHeight(px: number) {
    const main = $('dbcMain')
    const wrap = root.querySelector<HTMLElement>('#dbcEditorWrap')
    if (!wrap) return
    const next = clampEditorHeight(px, main.getBoundingClientRect().height)
    state.editorHeight = next
    wrap.style.height = `${next}px`
  }

  function persistEditorHeight() {
    try { localStorage.setItem(SPLIT_STORAGE_KEY, String(state.editorHeight)) } catch { /* ignore restricted storage */ }
  }

  $('dbcMain').addEventListener('pointerdown', e => {
    const splitter = (e.target as HTMLElement).closest<HTMLElement>('#dbcSplitter')
    if (!splitter || e.button !== 0) return
    const wrap = root.querySelector<HTMLElement>('#dbcEditorWrap')
    if (!wrap) return
    e.preventDefault()
    const startY = e.clientY
    const startHeight = wrap.getBoundingClientRect().height
    splitter.classList.add('dragging')
    document.body.classList.add('dbc-resizing')
    try { splitter.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    const onMove = (ev: PointerEvent) => setEditorHeight(startHeight + (ev.clientY - startY))
    const onUp = () => {
      splitter.classList.remove('dragging')
      document.body.classList.remove('dbc-resizing')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      persistEditorHeight()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  })

  $('dbcMain').addEventListener('dblclick', e => {
    if ((e.target as HTMLElement).closest('#dbcSplitter')) {
      setEditorHeight(EDITOR_DEFAULT_HEIGHT)
      persistEditorHeight()
      return
    }
    const td = (e.target as HTMLElement).closest<HTMLElement>('td[data-r][data-c]')
    const ctx = currentEditable()
    if (!td || !ctx) return
    ctx.edit.editingCell = { row: Number(td.dataset.r), col: Number(td.dataset.c) }
    renderMain()
    const input = root.querySelector<HTMLInputElement>('.dbc-cell-input')
    if (input) { input.focus(); input.select() }
  })

  /** Metadata prefetch feeds the CodeMirror completion source with tables/columns/aliases. */
  function prefetchMetadata(tab: Tab) {
    const cid = tab.connectionId
    const db = tab.db ?? connectionOf(cid)?.database ?? ''
    const key = `${cid}:${db}`
    if (state.compPrefetched.has(key)) return
    const needRoot = !state.nodeCache.has(`ds:${cid}`)
    const needDb = Boolean(db) && !state.nodeCache.has(`db:${cid}:${db}`)
    if (!needRoot && !needDb) return
    state.compPrefetched.add(key)
    void (needRoot ? loadMetadata(cid, []) : loadMetadata(cid, [db])).catch(() => {})
  }

  function gridKey(tab: Tab): string {
    if (tab.kind === 'data') {
      return `d:${tab.id}:${tab.page ?? 1}:${tab.filter ?? ''}:${tab.sortCol ?? ''}:${tab.sortDir ?? ''}`
    }
    return `c:${tab.id}:${tab.activeResult ?? 0}:${tab.stmtSql ?? ''}`
  }

  function syncTabEdit(tab: Tab, d?: ExecutionResult): GridEditState | undefined {
    if (!d?.editable) { tab.edit = undefined; return undefined }
    const key = gridKey(tab)
    if (tab.edit?.key !== key) tab.edit = emptyGridEdit(key)
    return tab.edit
  }

  function renderEditBar(info: EditableInfo, edit: GridEditState | undefined): string {
    const pending = pendingCount(edit)
    const sel = edit?.selected.size ?? 0
    return `<div class="dbc-edit-bar">
      <span class="dbc-edit-hint">${t('grid.editableHint', { schema: esc(info.schema), table: esc(info.table), pks: esc(info.primaryKeys.join(', ')) })}</span>
      <div style="flex:1"></div>
      <button class="dbc-btn sm" id="dbcEditAdd">${t('grid.addRow')}</button>
      <button class="dbc-btn sm danger" id="dbcEditDel" ${sel ? '' : 'disabled'}>${t('grid.deleteSelected')}${sel ? ` (${sel})` : ''}</button>
      <button class="dbc-btn sm" id="dbcEditUndo" ${pending ? '' : 'disabled'}>${t('common.undo')}</button>
      <button class="dbc-btn sm primary" id="dbcEditSave" ${pending ? '' : 'disabled'}>${t('grid.saveChanges')}${pending ? ` (${pending})` : ''}</button>
    </div>`
  }

  function formatLabel(fmt: CellFormat): string {
    return fmt.labelKey ? t(fmt.labelKey) : fmt.label
  }

  function syncNewRowInput(td: HTMLElement | null | undefined, value: unknown): void {
    const inp = td?.querySelector<HTMLInputElement>('.dbc-new-input')
    if (inp) inp.value = value === null || value === undefined ? '' : String(value)
  }

  function flashNewRowInput(td: HTMLElement | null | undefined): void {
    const inp = td?.querySelector<HTMLInputElement>('.dbc-new-input')
    if (!inp) return
    inp.classList.remove('dbc-sc-flash')
    void inp.offsetWidth
    inp.classList.add('dbc-sc-flash')
    setTimeout(() => inp.classList.remove('dbc-sc-flash'), 650)
  }

  let activePicker: FlatpickrInstance | null = null

  function closePickerPop(): void {
    if (activePicker) {
      try { activePicker.destroy() } catch { /* ignore destroy errors during teardown */ }
      activePicker = null
    }
    root.querySelectorAll('.dbc-sc-pop').forEach(p => p.remove())
  }

  function commitPickedDate(addr: string, fmt: CellFormat, date: Date): void {
    const ctx = currentEditable()
    if (!ctx) return
    const [i, c] = addr.split(':').map(Number)
    const col = ctx.d.columns![c]
    const name = col?.[0]
    if (!name || !ctx.edit.inserts[i]) return
    const kind = columnKind(col[1])
    const next = fmt.format(date)
    ctx.edit.inserts[i][name] = normalizeCellValue(kind, String(next), fmt.id)
    const td = root.querySelector<HTMLInputElement>(`.dbc-new-input[data-nr="${i}"][data-c="${c}"]`)?.closest('td')
    syncNewRowInput(td, ctx.edit.inserts[i][name])
    flashNewRowInput(td)
    setTimeout(() => closePickerPop(), 0)
    toast(t('cell.picked', { value: String(ctx.edit.inserts[i][name]) }))
  }

  /** Flatpickr inline calendar popover, themed with DSH light/dark tokens. */
  function openPickerPop(anchor: HTMLElement, addr: string, fmt: CellFormat, current: unknown): void {
    closePickerPop()
    const pop = document.createElement('div')
    pop.className = 'dbc-sc-pop'
    const head = document.createElement('div')
    head.className = 'dbc-sc-pop-head'
    const title = document.createElement('span')
    title.className = 'dbc-sc-pop-title'
    title.textContent = `${t('cell.pick')} · ${formatLabel(fmt)}`
    const close = document.createElement('button')
    close.className = 'dbc-sc-pop-close'
    close.type = 'button'
    close.title = t('cell.closePicker')
    close.textContent = '×'
    head.append(title, close)
    const holder = document.createElement('div')
    holder.className = 'dbc-sc-pop-calendar'
    const input = document.createElement('input')
    input.className = 'dbc-sc-pop-input'
    input.type = 'text'
    input.dataset.picker = addr
    input.value = pickerValue(fmt, current)
    holder.appendChild(input)
    pop.append(head, holder)
    const main = root.querySelector<HTMLElement>('#dbcMain') ?? root
    main.appendChild(pop)
    const opts = pickerOptions(fmt)
    const r = anchor.getBoundingClientRect()
    const popW = 316
    const popH = opts.noCalendar ? 110 : 340
    const left = Math.max(8, Math.min(r.left - 80, window.innerWidth - popW - 8))
    let top = r.bottom + 6
    if (top + popH > window.innerHeight - 8) top = Math.max(8, r.top - popH - 6)
    pop.style.top = `${top}px`
    pop.style.left = `${left}px`
    activePicker = flatpickr(input, {
      ...opts,
      inline: true,
      appendTo: holder,
      defaultDate: input.value || undefined,
      locale: locale === 'zh' ? Mandarin : 'default',
      onChange: dates => {
        if (!dates.length) return
        commitPickedDate(addr, fmt, dates[0])
      },
    })
    input.focus()
  }

  /** New-row cell: specialized format picker + manual input for temporal / JSON / boolean / UUID columns. */
  function renderNewRowCell(
    i: number, c: number, name: string, type: string,
    rec: Record<string, unknown>, edit?: GridEditState,
  ): string {
    const kind = columnKind(type)
    const val = rec[name] === null || rec[name] === undefined ? '' : String(rec[name])
    const addr = `${i}:${c}`
    const formats = formatsForKind(kind)
    const quick = quickOptionsForKind(kind)
    if (!formats.length && !quick.length) {
      return `<td><input class="dbc-new-input" data-nr="${i}" data-c="${c}" value="${esc(val)}" placeholder="${esc(name)}"></td>`
    }
    if (formats.length) {
      const selected = edit?.cellFormats.get(addr) ?? defaultFormatFor(kind)
      const fmt = formatById(selected) ?? formats[0]
      const options = formats.map(f =>
        `<option value="${f.id}" ${f.id === fmt.id ? 'selected' : ''}>${esc(formatLabel(f))}</option>`).join('')
      return `<td class="dbc-special-cell"><div class="dbc-sc-inner">
        <select class="dbc-sc-fmt" data-fmt="${addr}" title="${t('cell.formatTitle')}">${options}</select>
        <input class="dbc-new-input" data-nr="${i}" data-c="${c}" value="${esc(val)}" placeholder="${esc(fmt.placeholder)}" title="${t('cell.manual')}">
        <button class="dbc-sc-btn" data-pick="${addr}" title="${t('cell.pick')}">${DG_ICONS.calendar}</button><button class="dbc-sc-btn" data-now="${addr}" title="${t('cell.now')}">${DG_ICONS.clock}</button>
      </div></td>`
    }
    const selected = edit?.cellFormats.get(addr) ?? ''
    const options = quick.map(o =>
      `<option value="${esc(o.id)}" ${o.id === selected ? 'selected' : ''}>${esc(o.labelKey ? t(o.labelKey) : o.label)}</option>`).join('')
    return `<td class="dbc-special-cell"><div class="dbc-sc-inner">
      <select class="dbc-sc-fmt" data-quick="${addr}" title="${t('cell.template')}">
        <option value="">${t('cell.template')}</option>${options}
      </select>
      <input class="dbc-new-input" data-nr="${i}" data-c="${c}" value="${esc(val)}" placeholder="${esc(name)}" title="${t('cell.manual')}">
    </div></td>`
  }

  function renderGrid(
    d?: ExecutionResult,
    edit?: GridEditState,
    opts?: { mode?: 'data'; sortCol?: string; sortDir?: 'asc' | 'desc' | null },
  ): string {
    if (!d?.columns?.length) return `<div class="dbc-empty">${t('common.noData')}</div>`
    const info = d.editable
    const cols = d.columns
    const rows = d.rows ?? []
    const pkSet = new Set(info?.primaryKeys ?? [])
    const selCol = info ? `<th class="dbc-rowsel-col"><input type="checkbox" class="dbc-all-check" title="${t('grid.selectAll')}"></th>` : ''
    const head = `<tr>${selCol}<th class="rownum">#</th>${cols.map(([n, type]) => {
      const sorted = opts?.mode === 'data' && opts.sortCol === n
      const caret = sorted ? (opts.sortDir === 'desc' ? '▼' : '▲') : opts?.mode === 'data' ? '<span class="dbc-dg-caret">▾</span>' : ''
      return `<th class="${opts?.mode === 'data' ? 'dbc-dg-th' : ''}${sorted ? ' sorted' : ''}"${opts?.mode === 'data' ? ` data-sort-col="${esc(n)}" title="${esc(t('data.sortColumn', { col: n }))}"` : ''}><span class="dbc-dg-th-label">${pkSet.has(n) ? '<span class="dbc-dg-pk" title="PK">PK</span>' : ''}${esc(n)}${caret}</span><span class="dbc-coltype">${esc(type)}</span></th>`
    }).join('')}</tr>`
    let body = ''
    for (let r = 0; r < rows.length; r++) {
      if (edit?.deleted.has(r)) continue
      const checked = edit?.selected.has(r) ? 'checked' : ''
      body += `<tr class="${checked ? 'dbc-row-selected' : ''}">${info
        ? `<td class="dbc-rowsel-col"><input type="checkbox" class="dbc-row-check" data-r="${r}" ${checked}></td>` : ''}
        <td class="rownum">${r + 1}</td>${cols.map(([n], c) => {
          const editing = edit?.editingCell?.row === r && edit?.editingCell?.col === c
          const v = effectiveCell(rows[r], r, c, edit?.edits)
          const dirty = edit?.edits.has(`${r}:${c}`)
          if (editing) {
            return `<td class="dbc-cell-editing"><div class="dbc-cell-editor"><input class="dbc-cell-input" data-r="${r}" data-c="${c}" value="${esc(v ?? '')}"><button class="dbc-cell-null" data-null="${r}:${c}" title="${t('grid.setNull')}">␀</button></div></td>`
          }
          return `<td class="${dirty ? 'dbc-cell-dirty' : ''}${v === null || v === undefined ? ' null' : ''}" ${info ? `data-r="${r}" data-c="${c}"` : ''} title="${esc(v ?? '')}">${v === null || v === undefined ? 'NULL' : esc(v)}</td>`
        }).join('')}</tr>`
    }
    for (let i = 0; i < (edit?.inserts.length ?? 0); i++) {
      const rec = edit!.inserts[i]
      body += `<tr class="dbc-row-new">${info ? '<td class="dbc-rowsel-col">＋</td>' : ''}<td class="rownum">${t('grid.newRow')}</td>${cols.map(([n, type], c) =>
        renderNewRowCell(i, c, n, type, rec, edit)).join('')}</tr>`
    }
    const bar = opts?.mode === 'data' ? '' : info ? renderEditBar(info, edit) : ''
    return bar + `<table class="dbc-grid${info ? ' dbc-grid-editable' : ''}${opts?.mode === 'data' ? ' dbc-dg-grid' : ''}"><thead>${head}</thead><tbody>${body}</tbody></table>`
  }

  function renderStmtBar(tab: Tab): string {
    const statuses = tab.stmtSql === tab.sql ? tab.stmtStatus : undefined
    if (!statuses?.length) return ''
    const ok = statuses.filter(s => s.status === 'ok').length
    const err = statuses.filter(s => s.status === 'error').length
    const skip = statuses.filter(s => s.status === 'skipped').length
    return `<div class="dbc-stmt-bar">
      <div class="dbc-stmt-pills">${statuses.map((s, i) =>
        `<button class="dbc-stmt-pill ${s.status}" data-stmt="${i}" title="${esc(s.text)}">${stmtMark(s.status, s.error?.message ?? s.status)}<span>${t('stmt.index', { n: i + 1 })}</span></button>`).join('')}</div>
      <span class="dbc-stmt-summary">${ok} ${t('stmt.ok')}${err ? ` · <em class="err">${err} ${t('stmt.error')}</em>` : ''}${skip ? ` · ${skip} ${t('stmt.skipped')}` : ''}</span>
    </div>`
  }

  function renderConsoleBody(tab: Tab): string {
    if (tab.activeResultTab === 'messages') {
      return renderStmtBar(tab) + ((tab.messages ?? []).length ? tab.messages!.map(m =>
        `<div class="dbc-msg"><b class="${m.tag === 'ERR' ? 'err' : ''}">${m.tag === 'ERR' ? '✗' : '✓'} ${esc(m.tag.toUpperCase())}</b> ${esc(m.text)}<div class="dbc-muted">${esc(m.sql ?? '')}</div>${m.detail ? `<div class="dbc-muted">${esc(m.detail)}</div>` : ''}</div>`).join('')
        : `<div class="dbc-empty">${t('result.noMessages')}</div>`)
    }
    if (tab.activeResultTab === 'history') {
      return (tab.history ?? []).length ? tab.history!.map(h => `<div class="dbc-msg"><span class="dbc-muted">${esc(h.t)}</span> ${esc(h.sql.replace(/\n/g, ' '))}</div>`).join('')
        : `<div class="dbc-empty">${t('result.noHistory')}</div>`
    }
    const bar = renderStmtBar(tab)
    const r = tab.results?.[tab.activeResult ?? 0]
    if (!r) return bar + `<div class="dbc-empty">${t('result.runHint')}</div>`
    if (r.error) return bar + `<div class="dbc-empty" style="color:var(--dbc-red)">${esc(r.error.message)}</div>`
    if (r.columns?.length) {
      const edit = syncTabEdit(tab, r)
      return bar + renderGrid(r, edit)
    }
    return bar + `<div class="dbc-empty">${r.affectedRows !== undefined ? t('result.affectedRows', { n: r.affectedRows }) : t('result.success')} · ${r.durationMs} ${t('common.ms')}</div>`
  }

  function setRunning(running: boolean) {
    const runBtn = root.querySelector<HTMLButtonElement>('#dbcRun')
    const cancelBtn = root.querySelector<HTMLButtonElement>('#dbcCancel')
    if (runBtn) runBtn.disabled = running
    if (cancelBtn) cancelBtn.disabled = !running
  }

  async function runQuery(confirmToken?: string, selectionOnly = false) {
    const tab = activeTab()
    if (!tab || tab.kind !== 'console' || !state.editor) return
    const sql = selectionOnly ? (state.editor.getSelection() || state.editor.getValue()) : state.editor.getValue()
    tab.sql = state.editor.getValue()
    state.runningTabId = tab.id
    setRunning(true)
    let res: { results: ExecutionResult[]; risks: RiskAssessment[]; statements?: StatementStatus[]; blocked: boolean; blockReason?: string; blockedStatement?: number; needsConfirm?: boolean; confirmToken?: string; txActive?: boolean }
    try {
      res = await req('/exec', {
        method: 'POST',
        body: JSON.stringify({
          consoleId: tab.id, connectionId: tab.connectionId, sql,
          autoCommit: state.autoCommit, confirmToken, stopOnError: state.stopOnError,
        }),
      })
    } catch (err) {
      toast((err as Error).message)
      return
    } finally {
      if (state.runningTabId === tab.id) { state.runningTabId = ''; setRunning(false) }
    }

    if (res.blocked && res.needsConfirm && res.confirmToken) {
      state.pendingHighRisk = { tab, sql, reason: res.blockReason ?? t('dialog.highRiskFallback'), token: res.confirmToken, selectionOnly }
      const c = connectionOf(tab.connectionId)
      const g = groupOf(c?.groupId ?? '')
      $('dbcConfirmWarn').textContent = g.env === 'prod' ? t('dialog.prodWarn', { name: g.name }) : t('dialog.generalWarn')
      $('dbcConfirmWarn').style.display = 'block'
      $('dbcConfirmTarget').textContent = `${c?.name ?? ''} · ${tab.db ?? ''}`
      $('dbcConfirmSql').textContent = sql
      $('dbcConfirmReason').textContent = res.blockReason ?? ''
      $('dbcConfirmOverlay').classList.add('show')
      return
    }
    if (res.blocked) { toast(res.blockReason ?? t('dialog.execBlocked')); return }
    tab.results = res.results
    tab.stmtStatus = res.statements
    tab.stmtSql = selectionOnly ? undefined : sql
    tab.tx = res.txActive ? 'active' : 'none'
    tab.activeResult = 0
    const newMsgs: NonNullable<Tab['messages']> = res.results.map((r, i) => ({
      tag: r.error ? 'ERR' : 'OK',
      text: r.error ? r.error.message : r.columns ? t('result.returnedRows', { n: r.rows?.length ?? 0 }) : t('result.affectedRows', { n: r.affectedRows ?? 0 }),
      sql: res.statements?.[i]?.text ?? sql.split(';')[i]?.trim() ?? '',
      detail: `${r.durationMs} ${t('common.ms')}${r.truncated ? t('result.truncated', { n: state.config.maxRows }) : ''}`,
    }))
    tab.messages = [...newMsgs, ...(tab.messages ?? [])].slice(0, 50)
    tab.history = [{ sql, t: `${res.results.reduce((s, r) => s + r.durationMs, 0)} ${t('common.ms')}` }].concat(tab.history ?? []).slice(0, 50)
    if (res.results.some(r => !r.error && /^\s*(CREATE|ALTER|DROP|TRUNCATE)/i.test(sql))) {
      await invalidate(tab.connectionId, 'ds')
    }
    await syncConnectionStates()
    renderMain()
    const skipped = res.statements?.filter(s => s.status === 'skipped').length ?? 0
    if (skipped) toast(t('toast.stoppedAfterFailure', { n: skipped }))
  }

  function currentEditable(): { tab: Tab; d: ExecutionResult; edit: GridEditState } | undefined {
    const tab = activeTab()
    if (!tab) return undefined
    const d = tab.kind === 'data' ? tab.data : tab.kind === 'console' ? tab.results?.[tab.activeResult ?? 0] : undefined
    if (!d?.editable || !d.columns) return undefined
    const edit = syncTabEdit(tab, d)
    return edit ? { tab, d, edit } : undefined
  }

  async function saveGridEdits(ctx: { tab: Tab; d: ExecutionResult; edit: GridEditState }) {
    const { tab, d, edit } = ctx
    const info = d.editable!
    const plans = collectMutations(edit, d.rows ?? [], d.columns!, info.primaryKeys)
    if (!plans.length) return
    let done = 0
    for (const p of plans) {
      const out = await req<ExecutionResult>('/row-mutate', {
        method: 'POST',
        body: JSON.stringify({
          consoleId: tab.id, connectionId: tab.connectionId,
          action: p.action, schema: info.schema, table: info.table,
          values: p.values, keyValues: p.keyValues,
        }),
      })
      if (out.error) { toast(t('toast.saveFailed', { i: done + 1, n: plans.length, error: out.error.message ?? String(out.error) })); return }
      done++
    }
    tab.edit = undefined
    toast(t('toast.savedChanges', { n: done }))
    if (tab.kind === 'data') await loadTableData(tab)
    else await runQuery()
    renderMain()
  }

  function commitCellInput(input: HTMLInputElement) {
    const ctx = currentEditable()
    if (!ctx) return
    const r = Number(input.dataset.r), c = Number(input.dataset.c)
    const cell = ctx.edit.editingCell
    if (!cell || cell.row !== r || cell.col !== c) return
    ctx.edit.edits.set(`${r}:${c}`, input.value)
    ctx.edit.editingCell = null
    renderMain()
  }

  $('dbcMain').addEventListener('mousedown', e => {
    if ((e.target as HTMLElement).closest('[data-null]')) e.preventDefault()
  })

  $('dbcMain').addEventListener('click', async e => {
    const el = e.target as HTMLElement
    if (el.classList.contains('dbc-sc-pop-close')) { closePickerPop(); return }
    if (!el.closest('.dbc-sc-pop')) closePickerPop()
    const tab = activeTab()
    if (!tab) return
    const editCtx = currentEditable()
    if (editCtx) {
      const { edit, d } = editCtx
      if (el.closest('#dbcEditAdd')) {
        const row: Record<string, unknown> = {}
        for (const [n] of d.columns!) row[n] = null
        edit.inserts.push(row)
        renderMain(); return
      }
      if (el.closest('#dbcEditDel')) {
        const rows = d.rows ?? []
        for (const r of edit.selected) {
          if (!rows[r]) continue
          edit.deleted.set(r, rowKeyValues(rows[r], d.columns!, d.editable!.primaryKeys))
          for (const key of [...edit.edits.keys()]) if (Number(key.split(':')[0]) === r) edit.edits.delete(key)
        }
        edit.selected.clear()
        renderMain(); return
      }
      if (el.closest('#dbcEditUndo')) { editCtx.tab.edit = undefined; renderMain(); return }
      if (el.closest('#dbcEditSave')) { await saveGridEdits(editCtx); return }
      const allCheck = el.closest<HTMLInputElement>('.dbc-all-check')
      if (allCheck) {
        const visible = (d.rows ?? []).map((_, i) => i).filter(i => !edit.deleted.has(i))
        const all = visible.length > 0 && visible.every(i => edit.selected.has(i))
        edit.selected.clear()
        if (!all) visible.forEach(i => edit.selected.add(i))
        renderMain(); return
      }
      const rowCheck = el.closest<HTMLInputElement>('.dbc-row-check')
      if (rowCheck) {
        const r = Number(rowCheck.dataset.r)
        if (rowCheck.checked) edit.selected.add(r)
        else edit.selected.delete(r)
        renderMain(); return
      }
      const nullBtn = el.closest<HTMLElement>('[data-null]')
      if (nullBtn) {
        const [r, c] = nullBtn.dataset.null!.split(':')
        edit.edits.set(`${r}:${c}`, null)
        edit.editingCell = null
        renderMain(); return
      }
      const pick = el.closest<HTMLElement>('[data-pick]')
      if (pick) {
        const addr = pick.dataset.pick!
        const [i, c] = addr.split(':').map(Number)
        const col = d.columns![c]
        if (!col || !edit.inserts[i]) return
        const fmt = formatById(edit.cellFormats.get(addr) ?? defaultFormatFor(columnKind(col[1])))
        if (!fmt) return
        openPickerPop(pick, addr, fmt, edit.inserts[i][col[0]])
        return
      }
      const now = el.closest<HTMLElement>('[data-now]')
      if (now) {
        const addr = now.dataset.now!
        const [i, c] = addr.split(':').map(Number)
        const col = d.columns![c]
        const name = col?.[0]
        if (!name || !edit.inserts[i]) return
        const kind = columnKind(col[1])
        const fmt = formatById(edit.cellFormats.get(addr) ?? defaultFormatFor(kind)) ?? formatsForKind(kind)[0]
        if (!fmt) return
        edit.cellFormats.set(addr, fmt.id)
        const next = fmt.format(new Date())
        edit.inserts[i][name] = normalizeCellValue(kind, String(next), fmt.id)
        const td = now.closest('td')
        syncNewRowInput(td, edit.inserts[i][name])
        flashNewRowInput(td)
        toast(t('cell.nowFilled', { value: String(edit.inserts[i][name]) }))
        return
      }
    }
    if (el.closest('#dbcRun')) { await runQuery(); return }
    if (el.closest('#dbcCancel')) {
      const r = await req<{ cancelled: boolean }>('/cancel', { method: 'POST', body: JSON.stringify({ consoleId: tab.id }) })
      toast(r.cancelled ? t('toast.cancelled') : t('toast.noActiveRun'))
      return
    }
    if (el.closest('#dbcFormat')) {
      if (state.editor?.format()) toast(t('toast.formatted'))
      else toast(t('editor.formatFailed'))
      return
    }
    if (el.closest('#dbcBegin') || el.closest('#dbcCommit') || el.closest('#dbcRollback')) {
      const action = el.closest('#dbcBegin') ? 'begin' : el.closest('#dbcCommit') ? 'commit' : 'rollback'
      await req('/tx', { method: 'POST', body: JSON.stringify({ consoleId: tab.id, action }) })
      tab.tx = action === 'begin' ? 'active' : 'none'
      renderTabs(); renderMain()
      toast(t(action === 'begin' ? 'toast.txBegun' : action === 'commit' ? 'toast.txCommitted' : 'toast.txRolledBack'))
      return
    }
    const pill = el.closest<HTMLElement>('[data-stmt]')
    if (pill && tab.kind === 'console' && tab.stmtStatus?.length) {
      const idx = Number(pill.dataset.stmt)
      const st = tab.stmtStatus[idx]
      if (!st) return
      if (st.status === 'skipped') { toast(t('toast.stmtSkipped')); return }
      tab.activeResult = resultIndexOfStatement(tab.stmtStatus, idx)
      tab.activeResultTab = 'result'
      renderMain(); return
    }
    if (el.closest('.dbc-rtab')) {
      tab.activeResultTab = el.closest<HTMLElement>('.dbc-rtab')!.dataset.rtab as Tab['activeResultTab']
      renderMain(); return
    }
    if (el.closest('#dbcExport')) {
      const r = tab.results?.[tab.activeResult ?? 0]
      if (r?.columns) downloadCsv(`${tab.name}.csv`, r.columns.map(x => x[0]), r.rows ?? [])
      return
    }
    if (tab.kind === 'data') {
      if (el.closest('#dbcDFilterClear')) {
        clearTimeout(filterTimer)
        tab.filter = ''
        await applyDataQuery(tab)
        root.querySelector<HTMLInputElement>('#dbcDFilter')?.focus()
        return
      }
      if (el.closest('#dbcDSortDir') && tab.sortCol) {
        tab.sortDir = tab.sortDir === 'desc' ? 'asc' : 'desc'
        await applyDataQuery(tab)
        return
      }
      const sortTh = el.closest<HTMLElement>('.dbc-dg-th[data-sort-col]')
      if (sortTh) {
        const col = sortTh.dataset.sortCol!
        if (tab.sortCol === col) {
          if (tab.sortDir === 'asc') tab.sortDir = 'desc'
          else if (tab.sortDir === 'desc') { tab.sortCol = undefined; tab.sortDir = null }
          else tab.sortDir = 'asc'
        } else {
          tab.sortCol = col
          tab.sortDir = 'asc'
        }
        await applyDataQuery(tab)
        return
      }
      if (el.closest('#dbcDRefresh')) { await applyDataQuery(tab); toast(t('toast.tableDataReloaded')); return }
      if (el.closest('#dbcDCount')) {
        tab.countRequested = true
        await loadTableData(tab); renderMain(); return
      }
      if (el.closest('#dbcDPageGo')) {
        const pageSize = tab.pageSize ?? state.config.defaultPageSize
        const input = root.querySelector<HTMLInputElement>('#dbcDPageJump')
        const page = Math.max(1, Number(input?.value ?? 1) || 1)
        const offset = (page - 1) * pageSize
        if (offset > state.config.maxOffset) { toast(t('data.pageTooFar', { n: state.config.maxOffset })); return }
        tab.useOffset = true
        tab.offset = offset
        tab.cursor = undefined
        tab.cursorStack = []
        tab.page = page
        await loadTableData(tab); renderMain(); return
      }
      if (el.closest('#dbcDExport') && tab.data?.columns) {
        const p = new URLSearchParams({
          locale, connectionId: tab.connectionId, schema: tab.schema ?? '', table: tab.table ?? '',
          limit: String(state.config.maxExportRows),
        })
        if (tab.filter) p.set('search', tab.filter)
        if (tab.sortCol && tab.sortDir) p.set('orderBy', `${tab.sortCol}:${tab.sortDir}`)
        await exportTableCsv(tab.table ?? 'table', p, el.closest<HTMLButtonElement>('#dbcDExport'))
        return
      }
      if (el.closest('#dbcDPrev')) {
        if (tab.useOffset) {
          const pageSize = tab.pageSize ?? state.config.defaultPageSize
          tab.offset = Math.max(0, (tab.offset ?? 0) - pageSize)
          tab.page = Math.max(1, (tab.page ?? 1) - 1)
        } else {
          tab.cursor = tab.cursorStack?.pop()
          tab.page = Math.max(1, (tab.page ?? 1) - 1)
        }
        await loadTableData(tab); renderMain(); return
      }
      if (el.closest('#dbcDNext') && tab.hasMore) {
        const pageSize = tab.pageSize ?? state.config.defaultPageSize
        const next = tab.data?.nextCursor
        if (!tab.useOffset && next !== undefined && next !== null) {
          tab.cursorStack?.push(tab.cursor)
          tab.cursor = next
        } else {
          // Cursor unavailable (no primary key / unsupported): fall back to offset pagination.
          if (!tab.useOffset) {
            tab.useOffset = true
            tab.offset = ((tab.page ?? 1) - 1) * pageSize
          }
          tab.offset = (tab.offset ?? 0) + pageSize
          tab.cursor = undefined
          tab.cursorStack = []
        }
        tab.page = (tab.page ?? 1) + 1
        await loadTableData(tab); renderMain(); return
      }
    }
    if (tab.kind === 'ddl') {
      if (el.closest('#dbcDDLRefresh')) {
        await loadTableDdl(tab); renderMain(); toast(t('ddl.reloaded')); return
      }
      if (el.closest('#dbcDDLCopy') && tab.ddl?.ddl) {
        try {
          await navigator.clipboard.writeText(tab.ddl.ddl)
        } catch {
          const ta = document.createElement('textarea')
          ta.value = tab.ddl.ddl
          document.body.appendChild(ta)
          ta.select()
          document.execCommand('copy')
          ta.remove()
        }
        toast(t('ddl.copied'))
        return
      }
    }
  })
  $('dbcMain').addEventListener('input', async e => {
    const el = e.target as HTMLInputElement
    if (el.classList.contains('dbc-new-input')) {
      const ctx = currentEditable()
      if (!ctx) return
      const i = Number(el.dataset.nr), c = Number(el.dataset.c)
      const col = ctx.d.columns![c]
      const name = col?.[0]
      if (name && ctx.edit.inserts[i]) {
        const fmtId = ctx.edit.cellFormats.get(`${i}:${c}`)
        ctx.edit.inserts[i][name] = normalizeCellValue(columnKind(col[1]), el.value, fmtId)
      }
      return
    }
    if (el.id === 'dbcDFilter') {
      const tab = activeTab()
      if (tab?.kind !== 'data') return
      const q = el.value
      tab.filter = q
      clearTimeout(filterTimer)
      filterTimer = setTimeout(async () => {
        const cur = activeTab()
        if (cur?.id !== tab.id || cur.kind !== 'data' || cur.filter !== q) return
        await applyDataQuery(cur)
        const input = root.querySelector<HTMLInputElement>('#dbcDFilter')
        if (input) { input.focus(); input.setSelectionRange(q.length, q.length) }
      }, 220)
      return
    }
  })
  $('dbcMain').addEventListener('change', async e => {
    const el = e.target as HTMLSelectElement
    if (el.id === 'dbcStopOnError') {
      state.stopOnError = (e.target as HTMLInputElement).checked
      try { localStorage.setItem(STOP_ON_ERROR_KEY, state.stopOnError ? '1' : '0') } catch { /* ignore restricted storage */ }
      return
    }
    if (el.id === 'dbcAutoCommit') {
      state.autoCommit = (e.target as HTMLInputElement).checked
      try { localStorage.setItem(AUTO_COMMIT_KEY, state.autoCommit ? '1' : '0') } catch { /* ignore restricted storage */ }
      return
    }
    if (el.id === 'dbcConnSwitch') {
      const tab = activeTab()
      if (tab?.kind === 'console') await switchTabConnection(tab.id, el.value)
      return
    }
    if (el.id === 'dbcDSort') {
      const tab = activeTab()
      if (tab?.kind === 'data') {
        tab.sortCol = el.value || undefined
        tab.sortDir = tab.sortCol ? 'asc' : null
        await applyDataQuery(tab)
      }
      return
    }
    const fmtSel = el.closest<HTMLSelectElement>('.dbc-sc-fmt')
    if (fmtSel && (fmtSel.dataset.fmt || fmtSel.dataset.quick)) {
      const ctx = currentEditable()
      if (!ctx) return
      const addr = fmtSel.dataset.fmt ?? fmtSel.dataset.quick!
      const [i, c] = addr.split(':').map(Number)
      const col = ctx.d.columns![c]
      const name = col?.[0]
      if (!name || !ctx.edit.inserts[i]) return
      const kind = columnKind(col[1])
      ctx.edit.cellFormats.set(addr, fmtSel.value)
      const td = fmtSel.closest('td')
      if (fmtSel.dataset.fmt) {
        const fmt = formatById(fmtSel.value) ?? formatsForKind(kind)[0]
        if (!fmt) return
        const cur = ctx.edit.inserts[i][name]
        const converted = cur === null || cur === undefined || cur === '' ? null : convertFormat(String(cur), fmt)
        const next = converted ?? fmt.format(new Date())
        ctx.edit.inserts[i][name] = normalizeCellValue(kind, String(next), fmt.id)
        syncNewRowInput(td, ctx.edit.inserts[i][name])
        flashNewRowInput(td)
      } else {
        const val = quickOptionValue(kind, fmtSel.value)
        ctx.edit.inserts[i][name] = val
        syncNewRowInput(td, val)
      }
      return
    }
  })
  $('dbcMain').addEventListener('focusout', e => {
    const target = e.target as HTMLElement
    if (target.classList.contains('dbc-cell-input')) commitCellInput(target as HTMLInputElement)
  })
  $('dbcMain').addEventListener('keydown', async e => {
    const el = e.target as HTMLElement
    if (e.key === 'Escape' && root.querySelector('.dbc-sc-pop')) { closePickerPop(); return }
    if (el.id === 'dbcDFilter' && e.key === 'Escape') {
      const tab = activeTab()
      if (tab?.kind === 'data' && tab.filter) {
        e.preventDefault()
        clearTimeout(filterTimer)
        tab.filter = ''
        await applyDataQuery(tab)
      }
      return
    }
    if (el.classList.contains('dbc-cell-input')) {
      if (e.key === 'Enter') { e.preventDefault(); commitCellInput(el as HTMLInputElement); return }
      if (e.key === 'Escape') {
        e.preventDefault()
        const ctx = currentEditable()
        if (ctx) { ctx.edit.editingCell = null; renderMain() }
        return
      }
    }
  })
  $('dbcConfirmExec').onclick = async () => {
    const pending = state.pendingHighRisk
    state.pendingHighRisk = null
    $('dbcConfirmOverlay').classList.remove('show')
    if (pending) await runQuery(pending.token, pending.selectionOnly)
  }

  function saveBlob(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    a.style.display = 'none'
    // Firefox 等浏览器要求锚点在文档中才能触发下载
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function downloadCsv(name: string, header: string[], rows: unknown[][]) {
    saveBlob(new Blob([toCsv(header, rows)], { type: 'text/csv;charset=utf-8' }), name)
    toast(t('toast.csvExported'))
  }

  /**
   * 服务端分批导出走 fetch + Blob：可识别 400/500 错误并以 toast 提示，
   * 不再用 `<a href>` 直接导航——失败时不会把内嵌 iframe 整页替换成 JSON 错误。
   */
  async function exportTableCsv(table: string, params: URLSearchParams, btn: HTMLButtonElement | null) {
    if (btn?.disabled) return
    if (btn) btn.disabled = true
    try {
      const res = await fetch(`${apiBase}/table-data/export?${params}`)
      if (!res.ok) {
        let detail = `HTTP ${res.status}`
        try {
          const body = await res.json() as { error?: string }
          if (body?.error) detail = body.error
        } catch { /* non-JSON error body */ }
        toast(t('toast.exportFailed', { error: detail }))
        return
      }
      saveBlob(await res.blob(), `${table || 'table'}.csv`)
      toast(t('toast.csvExported'))
    } catch (err) {
      toast(t('toast.exportFailed', { error: (err as Error).message }))
    } finally {
      if (btn) btn.disabled = false
    }
  }

  /* ---------- Datasource dialog (驱动注册表 + Schema 表单) ---------- */
  function renderDriverList() {
    const q = $<HTMLInputElement>('dbcDriverSearch').value.trim().toLowerCase()
    const cats = new Map<string, DriverInfo[]>()
    for (const d of state.drivers) {
      if (q && !`${d.label} ${d.type} ${d.category}`.toLowerCase().includes(q)) continue
      if (!cats.has(d.category)) cats.set(d.category, [])
      cats.get(d.category)!.push(d)
    }
    $('dbcDriverList').innerHTML = [...cats].map(([cat, list]) =>
      `<div class="dbc-driver-cat">${esc(cat)}</div>` + list.map(d =>
        `<div class="dbc-driver-item ${d.type === state.dsType ? 'sel' : ''}" data-driver="${d.type}">
          ${driverIcon(d.type, d.badgeClass, d.badge)}<span>${esc(d.label)}</span>${d.ext ? '<small>SPI</small>' : ''}</div>`).join('')).join('')
  }

  function renderDriverForm(existing?: ConnectionView) {
    const def = driverOf(state.dsType)!
    const valOf = (f: SerializableField) => {
      if (existing) {
        if (f.key === 'name') return existing.name
        if (f.key === 'host') return (existing.host ?? '').split(':')[0]
        if (f.key === 'port') return existing.port
        if (f.key === 'database') return existing.database ?? ''
        if (f.key === 'username') return existing.username ?? ''
        const opt = existing.options?.[f.key]
        if (opt !== undefined) return opt
        if (f.type === 'checkbox') return f.default === true
        return f.default ?? ''
      }
      if (f.type === 'checkbox') return f.default === true
      return f.default ?? ''
    }
    const fieldHtml = (f: SerializableField) => {
      const v = valOf(f)
      const span = f.type === 'checkbox' ? ' span-2' : ''
      const ph = f.type === 'password' ? t(existing ? 'dialog.pwPlaceholderEdit' : 'dialog.pwPlaceholderNew') : ''
      const ctrl = f.type === 'checkbox'
        ? `<label class="dbc-check${span}"><input type="checkbox" data-field="${f.key}" ${v ? 'checked' : ''}>${esc(f.label)}</label>`
        : f.type === 'select'
          ? `<div class="dbc-field"><label>${esc(f.label)}</label><select data-field="${f.key}">${(f.options ?? []).map(o => { const k = `driver.option.${o}`; const label = t(k); return `<option value="${esc(o)}" ${o === v ? 'selected' : ''}>${esc(label === k ? o : label)}</option>` }).join('')}</select></div>`
          : `<div class="dbc-field${span}"><label>${esc(f.label)}${f.note ? ` <small>· ${esc(f.note)}</small>` : ''}</label>
             <input type="${f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text'}" data-field="${f.key}" value="${esc(v)}" placeholder="${esc(ph)}" ${f.required ? 'required' : ''}></div>`
      return `<div data-cond="${f.key}">${ctrl}</div>`
    }
    const sections = [...new Set(def.fields.filter(f => !f.advanced).map(f => f.section))]
    let html = `<div class="dbc-driver-head">${driverIcon(def.type, def.badgeClass, def.badge, 'lg')}<b>${esc(def.label)}</b></div>
      <div class="dbc-muted">${esc(def.description)}</div>
      <div class="dbc-section">${t('dialog.belongsTo')}</div>
      <div class="dbc-form-grid"><div class="dbc-field"><label>${t('dialog.groupLabel')}</label><select data-field="groupId">
        ${state.groups.map(g => `<option value="${g.id}" ${(existing?.groupId ?? state.dsGroup) === g.id ? 'selected' : ''}>${esc(g.name)} · ${g.env.toUpperCase()}</option>`).join('')}
      </select></div><div class="dbc-field"><label>${t('common.envAttr')}</label><div class="dbc-env-hint" id="dbcEnvHint"></div></div></div>`
    for (const sec of sections) {
      html += `<div class="dbc-section">${esc(sec)}</div><div class="dbc-form-grid">${def.fields.filter(f => f.section === sec).map(fieldHtml).join('')}</div>`
    }
    const adv = def.fields.filter(f => f.advanced)
    if (adv.length) {
      html += `<div class="dbc-adv-toggle" id="dbcAdvToggle">${state.advOpen ? t('dialog.collapseAdvanced') : t('dialog.expandAdvanced')}</div>
        <div class="dbc-form-grid ${state.advOpen ? '' : 'hidden'}" id="dbcAdvPanel">${adv.map(fieldHtml).join('')}</div>`
    }
    $('dbcDriverForm').innerHTML = html
    updateConditional()
  }

  function formValues(): Record<string, unknown> {
    const vals: Record<string, unknown> = {}
    $('dbcDriverForm').querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-field]').forEach(el => {
      vals[el.dataset.field!] = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value
    })
    return vals
  }

  function updateConditional() {
    const vals = formValues()
    for (const f of driverOf(state.dsType)?.fields ?? []) {
      const wrap = $('dbcDriverForm').querySelector<HTMLElement>(`[data-cond="${f.key}"]`)
      if (wrap) wrap.style.display = (!f.whenField || vals[f.whenField]) ? '' : 'none'
    }
    const hint = $('dbcEnvHint')
    if (hint) {
      const g = groupOf(String(vals.groupId ?? state.dsGroup))
      hint.innerHTML = g.env === 'prod'
        ? `<span style="color:var(--dbc-red)">${t('dialog.prodEnvHint')}</span>`
        : t('dialog.envHint', { env: g.env.toUpperCase() })
    }
  }

  function openDsDialog(existing?: ConnectionView) {
    state.editingConnectionId = existing?.id ?? ''
    state.dsType = existing?.type ?? 'mysql'
    state.dsGroup = existing?.groupId ?? state.groups.find(g => g.env === 'dev')?.id ?? 'ungrouped'
    state.advOpen = false
    $('dbcDsTitle').textContent = t(existing ? 'dialog.editDataSource' : 'dialog.newDataSource')
    $<HTMLInputElement>('dbcDriverSearch').value = ''
    $('dbcTestResult').textContent = ''
    $('dbcTestResult').title = ''
    renderDriverList(); renderDriverForm(existing)
    $('dbcDsOverlay').classList.add('show')
  }

  $('dbcDriverSearch').addEventListener('input', renderDriverList)
  $('dbcDriverList').addEventListener('click', e => {
    const it = (e.target as HTMLElement).closest<HTMLElement>('.dbc-driver-item')
    if (!it) return
    state.dsType = it.dataset.driver!
    state.advOpen = false
    renderDriverList(); renderDriverForm()
  })
  $('dbcDriverForm').addEventListener('input', updateConditional)
  $('dbcDriverForm').addEventListener('change', updateConditional)
  $('dbcDriverForm').addEventListener('click', e => {
    if (!(e.target as HTMLElement).closest('#dbcAdvToggle')) return
    state.advOpen = !state.advOpen
    $('dbcAdvToggle').textContent = state.advOpen ? t('dialog.collapseAdvanced') : t('dialog.expandAdvanced')
    $('dbcAdvPanel').classList.toggle('hidden', !state.advOpen)
  })
  $('dbcTestConn').onclick = async () => {
    const vals = formValues()
    const r = await req<{ ok: boolean; version?: string; latencyMs: number; error?: string }>('/test-connection', {
      method: 'POST',
      body: JSON.stringify({
        connectionId: state.editingConnectionId || undefined,
        config: { ...vals, type: state.dsType, port: Number(vals.port ?? driverOf(state.dsType)?.defaultPort) },
        password: vals.password,
      }),
    })
    const testText = r.ok ? t('toast.connectSuccess', { version: r.version ?? '', ms: r.latencyMs }) : t('toast.testFailed', { error: r.error ?? '' })
    const testEl = $('dbcTestResult')
    testEl.textContent = testText
    testEl.title = testText
    testEl.style.color = r.ok ? 'var(--dbc-green)' : 'var(--dbc-red)'
  }
  $('dbcSaveDs').onclick = async () => {
    const def = driverOf(state.dsType)!, vals = formValues()
    for (const f of def.fields.filter(x => x.required)) {
      if (!String(vals[f.key] ?? '').trim()) { toast(t('toast.fillRequired', { field: f.label })); return }
    }
    const body: Record<string, unknown> = { ...vals, type: state.dsType, port: Number(vals.port ?? def.defaultPort) }
    if (!String(body.password ?? '')) delete body.password
    if (state.editingConnectionId) {
      await req(`/connections/${state.editingConnectionId}`, { method: 'PATCH', body: JSON.stringify(body) })
    } else {
      await req('/connections', { method: 'POST', body: JSON.stringify(body) })
    }
    await refreshConnections()
    $('dbcDsOverlay').classList.remove('show')
    const pw = String(vals.password ?? '')
    const envMatch = pw.match(/^env\(([^)]+)\)$/)
    const hint = envMatch
      ? t('toast.boundEnv', { name: envMatch[1] })
      : pw ? t('toast.pwEncrypted')
        : state.editingConnectionId ? t('toast.pwKept') : t('toast.pwNone')
    const mainMsg = state.editingConnectionId ? t('toast.connectionUpdated') : t('toast.connectionSaved', { name: String(vals.name ?? '') })
    toast(`${mainMsg}${t('toast.saveHintWrap', { hint })}`)
  }

  /* ---------- Group management ---------- */
  function renderGroupRows() {
    $('dbcGroupRows').innerHTML = state.groups.map((g, i) => {
      const count = state.connections.filter(c => c.groupId === g.id).length
      return `<div class="dbc-group-row">
        <i class="dbc-gdot" style="background:${g.color}"></i><b>${esc(g.name)}</b>
        <span class="dbc-muted">${g.env.toUpperCase()}</span><span class="dbc-muted">${t('group.connectionCount', { n: count })}</span>
        <button class="dbc-btn sm" data-up="${g.id}" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="dbc-btn sm" data-down="${g.id}" ${i === state.groups.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="dbc-btn sm" data-del="${g.id}" data-i18n="common.delete">${t('common.delete')}</button></div>`
    }).join('')
  }
  $('dbcGroupRows').addEventListener('click', async e => {
    const el = e.target as HTMLElement
    const up = el.closest<HTMLElement>('[data-up]'), down = el.closest<HTMLElement>('[data-down]'), del = el.closest<HTMLElement>('[data-del]')
    if (up || down) {
      const ids = state.groups.map(g => g.id), idx = ids.indexOf((up ?? down)!.dataset[up ? 'up' : 'down']!)
      const swap = up ? idx - 1 : idx + 1
      if (swap >= 0 && swap < ids.length) { [ids[idx], ids[swap]] = [ids[swap], ids[idx]] }
      state.groups = await req<DataSourceGroup[]>('/groups/reorder', { method: 'POST', body: JSON.stringify({ ids }) }).catch(async () => {
        for (let k = 0; k < ids.length; k++) await req(`/groups/${ids[k]}`, { method: 'PATCH', body: JSON.stringify({ order: k + 1 }) })
        return req<DataSourceGroup[]>('/groups')
      })
      renderGroupRows(); renderTree()
    } else if (del) {
      const id = del.dataset.del!
      const target = state.groups.find(g => g.id !== id)?.id ?? 'ungrouped'
      const count = state.connections.filter(c => c.groupId === id).length
      if (count && !confirm(t('group.deleteConfirm', { count, target: groupOf(target).name }))) return
      await req(`/groups/${id}?target=${encodeURIComponent(target)}`, { method: 'DELETE' })
      state.groups = await req<DataSourceGroup[]>('/groups')
      await refreshConnections(); renderGroupRows()
      toast(t('group.deleted', { count }))
    }
  })
  $('dbcGAdd').onclick = async () => {
    const name = ($('dbcGName') as HTMLInputElement).value.trim()
    if (!name) { toast(t('toast.groupNameRequired')); return }
    await req('/groups', { method: 'POST', body: JSON.stringify({ name, env: ($('dbcGEnv') as HTMLSelectElement).value, color: ($('dbcGColor') as HTMLInputElement).value }) })
    state.groups = await req<DataSourceGroup[]>('/groups')
    ;($('dbcGName') as HTMLInputElement).value = ''
    renderGroupRows(); renderTree(); toast(t('toast.groupCreated', { name }))
  }

  /* ---------- Global ---------- */
  async function refreshConnections() {
    state.connections = await req<ConnectionView[]>('/connections')
    state.groups = await req<DataSourceGroup[]>('/groups')
    renderTree(); renderTabs(); renderMain()
  }
  async function syncConnectionStates() {
    state.connections = await req<ConnectionView[]>('/connections')
    renderTree()
  }
  async function toggleConn(cid: string, kind: 'connect' | 'disconnect') {
    try {
      const r = await req<{ ok: boolean; latencyMs?: number; closed?: number; error?: string }>(
        `/connections/${encodeURIComponent(cid)}/${kind}`, { method: 'POST' },
      )
      if (kind === 'connect') {
        toast(r.ok ? t('toast.connected', { ms: r.latencyMs ?? 0 }) : t('toast.connectFailed', { error: r.error ?? '' }))
      } else {
        toast(t('toast.disconnected', { n: r.closed ?? 0 }))
      }
    } catch (err) {
      toast((err as Error).message)
    }
    await syncConnectionStates()
  }

  $('dbcAddDs').onclick = () => openDsDialog()
  $('dbcManageGroups').onclick = () => { renderGroupRows(); $('dbcGroupOverlay').classList.add('show') }
  $('dbcRefreshAll').onclick = async () => {
    for (const c of state.connections) await invalidate(c.id, 'ds')
    state.nodeCache.clear(); renderTree(); toast(t('toast.allMetadataRefreshed'))
  }
  $('dbcSearch').addEventListener('input', e => { state.search = (e.target as HTMLInputElement).value; renderTree() })
  function showCacheDetails() {
    const s = state.cache.stats
    $('dbcCacheBody').innerHTML = `<div class="dbc-muted" style="margin-bottom:8px">${t('cache.detailStat', { entries: s.entries, hits: s.hits, misses: s.misses, forced: s.forced })}</div>
      <table class="dbc-grid"><thead><tr><th>${t('cache.colKey')}</th><th>${t('cache.colFetches')}</th><th>${t('cache.colHits')}</th><th>${t('cache.colStatus')}</th></tr></thead><tbody>
      ${state.cache.entries.map(e => `<tr><td>${esc(e.key)}</td><td>${e.count}</td><td>${e.hits}</td><td>${e.stale ? t('cache.stale') : t('cache.valid')}</td></tr>`).join('')}
      </tbody></table>`
    $('dbcCacheOverlay').classList.add('show')
  }
  $('dbcCacheStat').addEventListener('click', e => {
    if ((e.target as HTMLElement).closest('#dbcAuditLink')) void showAuditDrawer()
    else showCacheDetails()
  })
  $('dbcExpireAll').onclick = async () => {
    state.cache = await req('/cache/expire', { method: 'POST' })
    $('dbcCacheOverlay').classList.remove('show'); renderTree(); toast(t('toast.allCacheExpired'))
  }
  async function showAuditDrawer() {
    const data = await req<{ records: Array<{ ts: number; connectionName: string; sql: string; risk: string; outcome: string; confirmed?: boolean; detail?: string }>; total: number }>('/audit?limit=100')
    $('dbcAuditBody').innerHTML = data.records.length
      ? `<table class="dbc-grid"><thead><tr><th>${t('audit.colTime')}</th><th>${t('audit.colConnection')}</th><th>${t('audit.colStatement')}</th><th>${t('audit.colRisk')}</th><th>${t('audit.colOutcome')}</th></tr></thead><tbody>
        ${data.records.map(r => `<tr><td>${esc(new Date(r.ts).toLocaleString())}</td><td>${esc(r.connectionName)}</td>
          <td title="${esc(r.detail ?? '')}">${esc(r.sql.replace(/\s+/g, ' ').slice(0, 140))}</td>
          <td>${esc(r.risk)}${r.confirmed ? ` · ${t('audit.confirmed')}` : ''}</td>
          <td>${esc(t(r.outcome === 'cancelled' ? 'audit.outcome.cancelled' : r.outcome === 'ok' ? 'common.success' : 'common.failed'))}</td></tr>`).join('')}
        </tbody></table>`
      : `<div class="dbc-empty">${t('audit.empty')}</div>`
    $('dbcAuditOverlay').classList.add('show')
  }
  $('dbcAuditClear').onclick = async () => {
    if (!confirm(t('audit.clearConfirm'))) return
    const out = await req<{ deleted: number }>('/audit', { method: 'DELETE' })
    toast(t('audit.cleared', { n: out.deleted }))
    await showAuditDrawer()
  }
  root.querySelectorAll<HTMLElement>('[data-close]').forEach(b => {
    b.onclick = () => $(b.dataset.close!).classList.remove('show')
  })
  root.querySelectorAll<HTMLElement>('.dbc-overlay').forEach(o => {
    o.onclick = e => { if (e.target === o) o.classList.remove('show') }
  })

  function renderAll() { renderTree(); renderTabs(); renderMain() }
  function applyStaticLocale() {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
    root.querySelectorAll<HTMLElement>('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n!) })
    root.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach(el => { el.setAttribute('title', t(el.dataset.i18nTitle!)) })
    root.querySelectorAll<HTMLElement>('[data-i18n-placeholder]').forEach(el => { el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder!)) })
  }
  function setLocale(next: string) {
    locale = normalizeLocale(next)
    T = createTranslator(locale)
    applyStaticLocale()
    renderAll()
    if ($('dbcDsOverlay').classList.contains('show')) {
      $('dbcDsTitle').textContent = t(state.editingConnectionId ? 'dialog.editDataSource' : 'dialog.newDataSource')
      renderDriverList()
      renderDriverForm(state.editingConnectionId ? connectionOf(state.editingConnectionId) : undefined)
    }
    if ($('dbcGroupOverlay').classList.contains('show')) renderGroupRows()
    if ($('dbcCacheOverlay').classList.contains('show')) showCacheDetails()
    if ($('dbcAuditOverlay').classList.contains('show')) void showAuditDrawer()
  }
  applyStaticLocale()
  void bootstrap()
  return { setLocale }
}
