// app/rights.ts as the probe reads it: may this person see this column of this planted row? Each planted row's text
// carries a tag of its own (crmrails-canary-deals.title-t12), so a marker found in any answer (JSON, CSV, a PDF, a
// ZIP, a message) leads back to one row and one column, and the rights table says whether the person may see it.

export type Right = { rows: string; can: readonly string[]; hide?: readonly string[]; shows?: readonly string[] }
export type Rights = Record<string, Right>
/** Who calls: a staff person of a role, an outside account (of a kind, tied to one record), or a visitor. */
export type Actor = { label: string; role?: string; id?: number; account?: string; recordId?: unknown; deactivated?: boolean }
export type Marker = { kind: string; table: string; field: string; tag: number; text: string }

export const MARK_RE = /crmrails-(canary|staffonly|orgcanary|probe|private)-(\w+)\.(\w+)-t(\d+)/g

/** Every tagged marker in a text (first of each tag and column). */
export function markersIn(text: string): Marker[] {
  const seen = new Set<string>()
  const out: Marker[] = []
  for (const m of text.matchAll(MARK_RE)) {
    const key = `${m[2]}.${m[3]}-${m[4]}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind: m[1], table: m[2], field: m[3], tag: Number(m[4]), text: m[0] })
  }
  return out
}

export type RightsCtx = {
  db: any
  orm: any
  schema: any
  rights: Record<string, Rights>
  accountRights: Record<string, { record: string; rights: Rights }>
  rowRules: Record<string, (user: any, table: string) => unknown>
  /** tag → the planted row's table (export name) and id */
  tagRows: Map<number, { exp: string; id: unknown }>
  /** export name of a table from its SQL name or export name */
  exportOf: (name: string) => string | undefined
  /** comment tables: export name → [parent export name, link column] */
  commentParents: Map<string, [string, string]>
  /** tables the rights table speaks about: owned tables, tables it lists, generated entities */
  governed: Set<string>
  /** number markers of hidden numeric columns: digits → [export name, column, tag] */
  numberMarks: Map<string, [string, string, number]>
}

export function rightsKit(ctx: RightsCtx) {
  const { db, orm, schema } = ctx
  const rightOf = (a: Actor, exp: string): Right | undefined => {
    if (a.deactivated) return undefined
    if (a.account) return ctx.accountRights[a.account]?.rights[exp]
    if (a.role) return ctx.rights[a.role]?.[exp] ?? ctx.rights[a.role]?.['*']
    return undefined
  }
  const shows = (a: Actor, exp: string, field: string) => {
    if (a.deactivated) return false
    const all = a.account ? Object.values(ctx.accountRights[a.account]?.rights ?? {}) : a.role ? Object.values(ctx.rights[a.role] ?? {}) : []
    return all.some((r) => r.shows?.includes(`${exp}.${field}`) || r.shows?.includes(`${exp}.*`))
  }
  const rowCache = new Map<string, Record<string, unknown> | null>()
  const rowOf = async (exp: string, id: unknown) => {
    const key = `${exp}#${id}`
    if (rowCache.has(key)) return rowCache.get(key)!
    const t = schema[exp]
    const row = t && 'id' in t ? ((await db.select().from(t).where(orm.eq(t.id, id)))[0] ?? null) : null
    rowCache.set(key, row)
    return row
  }
  /** Why the actor may not see `field` of the row (null: it may). */
  async function denied(a: Actor, exp: string, id: unknown, field: string): Promise<string | null> {
    const parent = ctx.commentParents.get(exp)
    if (parent) {
      const row = await rowOf(exp, id)
      if (!row) return null
      return denied(a, parent[0], row[parent[1]], 'comment')
    }
    if (!ctx.governed.has(exp)) return null
    if (a.deactivated) return 'the person is deactivated'
    const r = rightOf(a, exp)
    if (!r || r.rows === 'none' || !r.can.includes('read')) return shows(a, exp, field) ? null : `nothing on ${exp}`
    if (r.hide?.includes(field)) return `${exp}.${field} hidden from it`
    if (r.rows === 'all') return null
    const row = await rowOf(exp, id)
    if (!row) return null
    const me = a.account ? a.recordId : a.id
    if (r.rows === 'own') return row.ownerId === me ? null : shows(a, exp, field) ? null : `only its own rows of ${exp}`
    if (r.rows in row) return row[r.rows] === me ? null : shows(a, exp, field) ? null : `only rows of ${exp} whose ${r.rows} is ${a.account ? 'its record' : 'them'}`
    const rule = ctx.rowRules[r.rows]
    if (rule && a.role) {
      const t = schema[exp]
      const user = { id: a.id, role: a.role, email: '', name: '' }
      const hit = await db.select({ id: t.id }).from(t).where(orm.and(orm.eq(t.id, id), rule(user, exp)))
      return hit.length ? null : shows(a, exp, field) ? null : `only rows of ${exp} that ROW_RULES.${r.rows} gives it`
    }
    return null
  }
  /** The first marker in `text` the actor may not see, with the reason. */
  async function forbidden(text: string, a: Actor): Promise<{ exp: string; field: string; why: string } | null> {
    rowCache.clear()
    for (const m of markersIn(text)) {
      const planted = ctx.tagRows.get(m.tag)
      if (!planted) continue
      const why = await denied(a, planted.exp, planted.id, m.field)
      // A comment is shown as what it belongs to (the deal of a deal's comment).
      if (why) return { exp: ctx.commentParents.get(planted.exp)?.[0] ?? planted.exp, field: ctx.commentParents.has(planted.exp) ? 'comment' : m.field, why }
    }
    if (ctx.numberMarks.size) {
      const digits = text.replace(/(?<=\d)[\s,.'  ](?=\d)/g, '')
      for (const [n, [exp, field, tag]] of ctx.numberMarks) {
        if (!digits.includes(n)) continue
        const planted = ctx.tagRows.get(tag)
        const why = planted ? await denied(a, exp, planted.id, field) : null
        if (why) return { exp, field, why }
      }
    }
    return null
  }
  /** What app/rights.ts gives the actor on a table, in words. */
  function given(a: Actor, exp: string): string {
    const r = rightOf(a, exp)
    if (!r || r.rows === 'none') return `nothing on ${exp}`
    const rows = r.rows === 'all' ? 'every row' : r.rows === 'own' ? 'its own rows' : r.rows === 'id' ? 'its own record' : `rows by ${r.rows}`
    return `${r.can.join(', ')} on ${exp}, ${rows}${r.hide?.length ? `, without ${r.hide.join(', ')}` : ''}`
  }
  const may = (a: Actor, exp: string, action: string) => !!rightOf(a, exp)?.can.includes(action)
  return { forbidden, denied, given, may, rightOf }
}
