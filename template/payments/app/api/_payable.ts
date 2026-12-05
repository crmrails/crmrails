// What can be paid for (crmrails add payments <table> adds an entry at the marker). Edit freely: business rules go here.
//   rows(where)  the rows of the table as the ledger reads them: the amount comes from here, never from a request
//   payer        who pays besides staff: an account kind (crmrails add accounts) and the row's link to its record
//   active       subscriptions only: the rows that get a charge each month (all rows without it)
//   onPaid / onRefunded  run in the same transaction as the status change, once per payment (class packs add credits)
import type { SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { db } from '../db/client'
import { type payments } from '../db/schema'
import { CURRENCY as APP_CURRENCY } from '../i18n'
// crmrails:payable-imports

/** The currency of every charge: PAYMENTS_CURRENCY in .env (USD, EUR, RUB…), else CURRENCY of app/i18n.ts. */
export const CURRENCY = (process.env.PAYMENTS_CURRENCY ?? APP_CURRENCY).toUpperCase()

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
export type Payment = typeof payments.$inferSelect
export type PayableRow = { id: number; ownerId: number; amountCents: number; payerId?: number | null }
export type Payable = {
  /** balance: paid in parts (an invoice, crmrails add invoices): rows() gives what is still owed, each charge asks for that. */
  kind: 'one-time' | 'package' | 'subscription' | 'balance'
  /** Shown to the payer on the provider's page and the pay link page: "<title> #12". */
  title: string
  id: SQLiteColumn
  owner: SQLiteColumn
  rows: (where?: SQL) => PromiseLike<PayableRow[]>
  /** The column of payments that holds the account's record (familyId), and the row's link to that record. */
  payer?: { kind: string; key: keyof Payment; link: SQLiteColumn }
  active?: SQL
  onPaid?: (tx: Tx, payment: Payment) => Promise<void>
  onRefunded?: (tx: Tx, payment: Payment) => Promise<void>
}

// crmrails:payable-rules

export const PAYABLE: Record<string, Payable> = {
  // crmrails:payable
}
