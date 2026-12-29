export interface GridEditState {
  key: string
  edits: Map<string, unknown>
  inserts: Array<Record<string, unknown>>
  /** Per-cell format/template selection for inserted rows, keyed by `${insertIndex}:${colIndex}` */
  cellFormats: Map<string, string>
  deleted: Map<number, Record<string, unknown>>
  selected: Set<number>
  editingCell: { row: number; col: number } | null
}

export interface MutationPlan {
  action: 'delete' | 'update' | 'insert'
  keyValues?: Record<string, unknown>
  values?: Record<string, unknown>
}

export function emptyGridEdit(key: string): GridEditState {
  return {
    key,
    edits: new Map(),
    inserts: [],
    cellFormats: new Map(),
    deleted: new Map(),
    selected: new Set(),
    editingCell: null,
  }
}

export function pendingCount(edit?: GridEditState): number {
  if (!edit) return 0
  return edit.edits.size + edit.inserts.length + edit.deleted.size
}

export function rowKeyValues(row: unknown[], columns: Array<[string, string]>, primaryKeys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const pk of primaryKeys) {
    const idx = columns.findIndex(([n]) => n === pk)
    if (idx >= 0) out[pk] = row[idx] ?? null
  }
  return out
}

export function effectiveCell(row: unknown[], rowIndex: number, colIndex: number, edits?: Map<string, unknown>): unknown {
  if (edits?.has(`${rowIndex}:${colIndex}`)) return edits.get(`${rowIndex}:${colIndex}`)
  return row[colIndex]
}

/** 按 delete → update → insert 顺序生成写入计划，跳过的语句不产生变更 */
export function collectMutations(
  edit: GridEditState,
  rows: unknown[][],
  columns: Array<[string, string]>,
  primaryKeys: string[],
): MutationPlan[] {
  const plans: MutationPlan[] = []
  for (const [, keyValues] of edit.deleted) {
    plans.push({ action: 'delete', keyValues })
  }
  const updates = new Map<number, Record<string, unknown>>()
  for (const [addr, value] of edit.edits) {
    if (edit.deleted.has(Number(addr.split(':')[0]))) continue
    const [rStr, cStr] = addr.split(':')
    const rowIdx = Number(rStr)
    const colIdx = Number(cStr)
    const name = columns[colIdx]?.[0]
    if (!name || !rows[rowIdx]) continue
    const changes = updates.get(rowIdx) ?? {}
    changes[name] = value
    updates.set(rowIdx, changes)
  }
  for (const [rowIdx, values] of updates) {
    plans.push({ action: 'update', keyValues: rowKeyValues(rows[rowIdx], columns, primaryKeys), values })
  }
  for (const values of edit.inserts) {
    // An empty text input must be bound as SQL NULL, not an empty string
    // (empty string fails on temporal / numeric columns).
    const clean: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(values)) clean[k] = v === '' ? null : v
    plans.push({ action: 'insert', values: clean })
  }
  return plans
}
