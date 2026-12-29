import { loadModule, parseSync } from 'libpg-query'
import type { RiskAssessment } from '../../shared/types.ts'
import { t } from '../i18n.ts'

/**
 * PostgreSQL security guard backed by the official PostgreSQL parser (libpg-query WASM).
 * AST verdicts replace keyword regexes for PostgreSQL only; MySQL / Redis keep the
 * hand-written lexical guard. Any load or parse failure returns `undefined` so
 * callers fall back to the lexical layer (never fail-open inside this module).
 */

type AstNode = Record<string, unknown>

let ready = false
let loading: Promise<boolean> | undefined

/** Loads the WASM parser once. Never rejects: failure keeps the lexical fallback active. */
export function ensurePgParserReady(): Promise<boolean> {
  if (ready) return Promise.resolve(true)
  if (!loading) {
    loading = loadModule()
      .then(() => { ready = true; return true })
      .catch(() => { loading = undefined; return false })
  }
  return loading
}

export function pgParserReady(): boolean { return ready }

function parsePg(statement: string): AstNode[] | undefined {
  if (!ready) return undefined
  try {
    const res = parseSync(statement) as { stmts?: Array<{ stmt?: AstNode }> }
    const nodes = (res.stmts ?? [])
      .map(s => s.stmt)
      .filter((n): n is AstNode => Boolean(n && Object.keys(n).length))
    return nodes.length ? nodes : undefined
  } catch {
    return undefined
  }
}

function tagOf(node: AstNode): { tag: string; body: AstNode } {
  const tag = Object.keys(node)[0] ?? ''
  return { tag, body: (node[tag] ?? {}) as AstNode }
}

/** CTE bodies (`WITH x AS (...)`), so data-modifying CTEs are inspected as real writes. */
function cteNodes(body: AstNode): AstNode[] {
  const wc = body.withClause as { ctes?: Array<{ CommonTableExpr?: { ctequery?: AstNode } }> } | undefined
  const out: AstNode[] = []
  for (const c of wc?.ctes ?? []) {
    const q = c?.CommonTableExpr?.ctequery
    if (q && Object.keys(q).length) out.push(q)
  }
  return out
}

/** `EXPLAIN ANALYZE` / `EXPLAIN (ANALYZE, ...)` really executes the inner statement. */
function explainAnalyzes(body: AstNode): boolean {
  const opts = (body.options ?? []) as Array<{ DefElem?: { defname?: string; arg?: { String?: { sval?: string } } | null } }>
  for (const o of opts) {
    const d = o?.DefElem
    if (!d || d.defname !== 'analyze') continue
    const sval = d.arg?.String?.sval
    if (sval === undefined) return true
    return !/^(false|off|0|no)$/i.test(sval.trim())
  }
  return false
}

const HIGH_DDL = new Set([
  'DropStmt', 'TruncateStmt', 'AlterTableStmt', 'RenameStmt', 'GrantStmt', 'RevokeStmt',
  'AlterOwnerStmt', 'AlterObjectSchemaStmt', 'DropRoleStmt', 'DropTableSpaceStmt', 'DropdbStmt',
])

function riskOfNode(node: AstNode): RiskAssessment {
  const { tag, body } = tagOf(node)
  if (tag === 'ExplainStmt') {
    if (!explainAnalyzes(body)) return { level: 'low', reason: t('risk.read') }
    const inner = body.query as AstNode | undefined
    return inner ? riskOfNode(inner) : { level: 'medium', reason: t('risk.unknown') }
  }
  if (tag === 'SelectStmt') {
    if (body.intoClause) return { level: 'high', reason: t('risk.selectInto') }
    for (const cte of cteNodes(body)) {
      if (riskOfNode(cte).level !== 'low') return { level: 'high', reason: t('risk.writableCte') }
    }
    return { level: 'low', reason: t('risk.read') }
  }
  if (tag === 'VariableShowStmt' || tag === 'TransactionStmt') {
    return { level: 'low', reason: t(tag === 'TransactionStmt' ? 'risk.transaction' : 'risk.read') }
  }
  if (tag === 'DeleteStmt' || tag === 'UpdateStmt') {
    return body.whereClause
      ? { level: 'medium', reason: t('risk.dml') }
      : { level: 'high', reason: t('risk.noWhere') }
  }
  if (tag === 'CopyStmt') {
    if (body.is_program) return { level: 'high', reason: t('risk.copyProgram') }
    return { level: 'medium', reason: t('risk.write') }
  }
  // DO 匿名块与 CALL 存储过程可执行任意 DDL/DML/系统操作，需二次确认
  if (tag === 'DoStmt') return { level: 'high', reason: t('risk.doBlock') }
  if (tag === 'CallStmt') return { level: 'high', reason: t('risk.call') }
  if (HIGH_DDL.has(tag)) return { level: 'high', reason: t('risk.ddl') }
  if (tag === 'InsertStmt' || tag === 'MergeStmt') return { level: 'medium', reason: t('risk.write') }
  return { level: 'medium', reason: t('risk.unknown') }
}

/** AST risk for PostgreSQL; `undefined` means "not parsed, use lexical fallback". */
export function pgAssessRisk(statement: string): RiskAssessment | undefined {
  const nodes = parsePg(statement)
  if (!nodes) return undefined
  let worst: RiskAssessment = { level: 'low', reason: t('risk.read') }
  for (const n of nodes) {
    const r = riskOfNode(n)
    if (r.level === 'high' || (r.level === 'medium' && worst.level === 'low')) worst = r
  }
  return worst
}

function isReadOnlyNode(node: AstNode): boolean {
  const { tag, body } = tagOf(node)
  if (tag === 'ExplainStmt') {
    if (explainAnalyzes(body)) return false
    const inner = body.query as AstNode | undefined
    return inner ? isReadOnlyNode(inner) : false
  }
  if (tag === 'SelectStmt') {
    if (body.intoClause) return false
    if (Array.isArray(body.lockingClause) && body.lockingClause.length) return false
    return cteNodes(body).every(isReadOnlyNode)
  }
  return tag === 'VariableShowStmt'
}

/** AST read-only verdict for PostgreSQL; `undefined` means "not parsed, use lexical fallback". */
export function pgIsReadOnly(statement: string): boolean | undefined {
  const nodes = parsePg(statement)
  if (!nodes) return undefined
  return nodes.every(isReadOnlyNode)
}

export type PgLimitDecision = 'append' | 'skip'

/**
 * Whether a row cap may be appended to this PostgreSQL statement.
 * `undefined` means the statement could not be parsed (lexical fallback decides).
 */
export function pgRowLimitDecision(statement: string): PgLimitDecision | undefined {
  const nodes = parsePg(statement)
  if (!nodes) return undefined
  if (nodes.length !== 1) return 'skip'
  const { tag, body } = tagOf(nodes[0])
  if (tag !== 'SelectStmt') return 'skip'
  if (body.limitCount || body.limitOffset) return 'skip'
  if (body.intoClause) return 'skip'
  if (Array.isArray(body.lockingClause) && body.lockingClause.length) return 'skip'
  if (cteNodes(body).some(c => !isReadOnlyNode(c))) return 'skip'
  return 'append'
}
