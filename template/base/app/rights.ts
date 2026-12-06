// Who may do what with each table: every staff role and every kind of outside account. The one place for access rules:
// visibleTo and allow() (app/api/_rights.ts) read it, and crmrails check calls every route as each role and account kind
// and compares the answers with it. Generators add lines here; change rights only here, and only after the user said yes.
// A role, an account kind or a table that is not listed gets nothing: 403 on its routes, no rows. `crmrails help rights`.
//   rows:  'own' rows whose ownerId is the person · 'all' every row · 'none' · a column that links to users ('assigneeId')
//          · or the name of a rule in ROW_RULES (app/api/_rights.ts) for anything else (a team, a region)
//   can:   read, create, update, delete, export (the list as a file), reassign (hand rows to another person)
//   hide:  columns of the table the role never gets (dropped from its answers and exports)
//   shows: columns of linked tables the role sees through these rows by design ('contacts.name'); check does not flag them
import type { Role } from './db/auth'

export type Action = 'read' | 'create' | 'update' | 'delete' | 'export' | 'reassign'
export type Right = { rows: 'own' | 'all' | 'none' | (string & {}); can: readonly Action[]; hide?: readonly string[]; shows?: readonly string[] }
/** Table (the name exported from app/db/schema.ts) → right; '*' = every table. */
export type Rights = Record<string, Right>

export const EVERYTHING = ['read', 'create', 'update', 'delete', 'export', 'reassign'] as const
export const WORK = ['read', 'create', 'update', 'delete', 'export'] as const
export const ADD = ['read', 'create', 'export'] as const
export const LOOK = ['read', 'export'] as const

export const RIGHTS: Partial<Record<Role, Rights>> = {
  admin: { '*': { rows: 'all', can: EVERYTHING } },
  manager: {
    // crmrails:rights-manager
  },
  // crmrails:rights
}

/** People outside the company (crmrails add accounts): each kind sees rows linked to its one record. rows = the link column. */
export const ACCOUNT_RIGHTS: Record<string, { record: string; rights: Rights }> = {
  // crmrails:account-rights
}

/** Tables whose rows keep their owner when a row they link to is handed to another person (ask the user first). */
export const OWNER_STAYS: string[] = [
  // crmrails:owner-stays
]

/** Columns unique across every owner on purpose ('invoices.number': one sequence): a taken value answers 409 to anyone. */
export const GLOBAL_UNIQUE: string[] = [
  // crmrails:global-unique
]

/**
 * Only admins: routers (app/api/<name>.ts and its page; 'changes': the Changes page and its Undo) and tables, whatever RIGHTS
 * gives another role ('appErrors': the error log, the Problems page). check calls them as every other role, account and visitor.
 */
export const ADMIN_ONLY: string[] = ['changes', 'appErrors']

/** Whether a staff page opens for this role: admins and managers see every page, other roles Home, My account and the tables they may read. */
export function pageOpens(role: Role, path: string) {
  if (role === 'admin' || role === 'manager') return true
  const table = path.split('/')[1]
  const rights = (RIGHTS as Record<string, Rights | undefined>)[role]
  return !table || table === 'account' || !!(rights?.[table] ?? rights?.['*'])?.can.includes('read')
}
