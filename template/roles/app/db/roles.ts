// Staff roles beyond admin and manager, and what each may do with each table. Written by `crmrails add role`; edit freely.
//   can:  'read' — look only; 'write' — also add, change and delete.
//   rows: 'own' — rows the person owns (ownerId); 'all' — every row; or a column that links to users,
//         e.g. 'assigneeId' — rows assigned to the person.
// A table not listed answers 403 to the role. Shared tables (no ownerId) show every row to anyone who may read them.
// app/api/_roles.ts applies this to the API; crmrails check calls every route as each role.
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
import type { Role } from './auth'
import type * as schema from './schema'

/** Names of the tables exported from app/db/schema.ts. */
export type TableName = { [K in keyof typeof schema]: (typeof schema)[K] extends SQLiteTable ? K : never }[keyof typeof schema]
export type Right = { can: 'read' | 'write'; rows: 'own' | 'all' | (string & {}) }

export const RIGHTS: Partial<Record<Role, Partial<Record<TableName, Right>>>> = {
  // crmrails:roles
}

/** Whether a staff page is for this role: admins and managers see every page, other roles Home and the tables they may read. */
export function pageOpens(role: Role, path: string) {
  if (role === 'admin' || role === 'manager') return true
  const table = path.split('/')[1]
  return !table || table in (RIGHTS[role] ?? {})
}
