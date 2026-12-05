// The sums of an invoice, a quote or a credit note, in one place (crmrails add invoices). No database here: lines in,
// cents out. app/api/_invoices.ts calls it on every write of a line and stores the result on the document.
//   Money is integer cents; a quantity is in thousandths (1.5 hours = 1500); a rate or a discount in basis points
//   (20 % = 2000). Halves round away from zero (2.5 → 3, -2.5 → -3).
//   Each line: amount = quantity × unit price, less its discount. A tax rate is exclusive (added on top of the amount) or
//   inclusive (already in it). ROUNDING says where the tax is rounded: 'line' (each line, then summed) or 'document'
//   (each rate once, on the sum of its lines; what most EU tax offices expect). Change it here only.

export const ROUNDING: 'line' | 'document' = 'line'

export type LineInput = { qtyMilli: number; unitCents: number; discountBp: number; rateBp: number; inclusive: boolean; taxName?: string }
export type LineAmounts = { discountCents: number; netCents: number; taxCents: number; grossCents: number }
export type TaxSum = { name: string; rateBp: number; inclusive: boolean; netCents: number; taxCents: number }
export type Totals = { discountCents: number; subtotalCents: number; taxCents: number; totalCents: number; taxes: TaxSum[] }

/** n / d rounded half away from zero, exactly (BigInt: a large quantity times a large price stays exact). */
export function divRound(n: number | bigint, d: number | bigint): number {
  const a = BigInt(n)
  const b = BigInt(d)
  if (b <= 0n) throw new Error('divRound: the divisor must be positive')
  const q = ((a < 0n ? -a : a) * 2n + b) / (2n * b)
  return Number(a < 0n ? -q : q)
}

/** A line's amounts: its discount, the amount without tax (net), the tax and the amount with tax (gross). */
export function lineAmounts(l: LineInput): LineAmounts {
  const base = divRound(BigInt(l.qtyMilli) * BigInt(l.unitCents), 1000)
  const discountCents = divRound(BigInt(base) * BigInt(l.discountBp), 10000)
  const amount = base - discountCents
  if (l.inclusive) {
    const netCents = divRound(BigInt(amount) * 10000n, 10000 + l.rateBp)
    return { discountCents, netCents, taxCents: amount - netCents, grossCents: amount }
  }
  const taxCents = divRound(BigInt(amount) * BigInt(l.rateBp), 10000)
  return { discountCents, netCents: amount, taxCents, grossCents: amount + taxCents }
}

/** The document's totals from its lines: subtotal (without tax, after discounts), the tax per rate, the total. */
export function documentTotals(lines: LineInput[], rounding: 'line' | 'document' = ROUNDING): Totals {
  const groups = new Map<string, TaxSum & { amountCents: number }>()
  let discountCents = 0
  for (const l of lines) {
    const a = lineAmounts(l)
    discountCents += a.discountCents
    const key = `${l.taxName ?? ''}|${l.rateBp}|${l.inclusive ? 1 : 0}`
    const g = groups.get(key) ?? { name: l.taxName ?? '', rateBp: l.rateBp, inclusive: l.inclusive, netCents: 0, taxCents: 0, amountCents: 0 }
    g.netCents += a.netCents
    g.taxCents += a.taxCents
    // What the lines of this rate come to after their discounts: with tax for an inclusive rate, without for an exclusive one.
    g.amountCents += l.inclusive ? a.grossCents : a.netCents
    groups.set(key, g)
  }
  const taxes: TaxSum[] = []
  for (const g of groups.values()) {
    if (rounding === 'document') {
      if (g.inclusive) {
        g.netCents = divRound(BigInt(g.amountCents) * 10000n, 10000 + g.rateBp)
        g.taxCents = g.amountCents - g.netCents
      } else {
        g.netCents = g.amountCents
        g.taxCents = divRound(BigInt(g.amountCents) * BigInt(g.rateBp), 10000)
      }
    }
    taxes.push({ name: g.name, rateBp: g.rateBp, inclusive: g.inclusive, netCents: g.netCents, taxCents: g.taxCents })
  }
  taxes.sort((a, b) => a.rateBp - b.rateBp || a.name.localeCompare(b.name))
  const subtotalCents = taxes.reduce((s, x) => s + x.netCents, 0)
  const taxCents = taxes.reduce((s, x) => s + x.taxCents, 0)
  return { discountCents, subtotalCents, taxCents, totalCents: subtotalCents + taxCents, taxes: taxes.filter((x) => x.rateBp !== 0 || x.name !== '' || x.taxCents !== 0) }
}

/** 1.5 → 1500 (thousandths); a percent 12.5 → 1250 (basis points). */
export const toMilli = (quantity: number) => Math.round(quantity * 1000)
export const toBp = (percent: number) => Math.round(percent * 100)
/** 1500 → '1.5'; 2000 → '20' (a quantity or a percent as people write it). */
export const fromMilli = (milli: number) => String(milli / 1000)
export const fromBp = (bp: number) => String(bp / 100)
