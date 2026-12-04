// Test code that gives a row a total of a chosen value: the child rows `add total` counts (crmrails.json "totals").
// Used by the tests that add view and add total calc: write.

const lit = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`

/** A total's value expression in code: a total over a period is a function. */
export const totalRef = (x) => (x.call ? `${x.expr}()` : x.expr)

/** Whether a total counts money (cents): its child field is a money field. */
export function totalIsMoney(config, x) {
  if (x.money !== undefined) return !!x.money
  if (x.fn !== 'sum') return false
  return config.entities?.[x.child]?.fields?.find((f) => f.key === x.field)?.type === 'money'
}

/**
 * Lines that seed the children of `row` (a variable of the test) so that total x of it is `value`; owned by `who`
 * (a variable from as()). null when the test cannot make that value: a calc: total, a period from a date of the row,
 * a negative or very large count.
 */
export function childLines(config, x, row, value, who) {
  if (x.calc || !x.child || (x.period && !['year', 'month', 'week'].includes(x.period))) return null
  const child = config.entities?.[x.child]
  if (!child) return null
  const cols = [`${x.link}: ${row}.id`, `${child.shared ? 'createdBy' : 'ownerId'}: ${who}.user.id`]
  if (config.tenants) cols.push(`orgId: ${who}.user.orgId`)
  if (x.where) cols.push(`${x.where.key}: ${typeof x.where.value === 'string' ? lit(x.where.value) : String(x.where.value)}`)
  if (x.period) cols.push(`${x.date}: new Date()`)
  const seed = (extra) => `  seed(${x.child}, { ${[...cols, ...extra].join(', ')} })`
  if (x.fn === 'count') {
    if (!x.sign) return value < 0 || value > 50 ? null : Array.from({ length: value }, () => seed([]))
    if (Math.abs(value) > 50) return null
    return Array.from({ length: Math.abs(value) }, () => seed([`${x.sign.key}: ${lit(value < 0 ? x.sign.minus[0] : x.sign.plus[0])}`]))
  }
  if (value === 0) return []
  if (x.sign) return [seed([`${x.field}: ${Math.abs(value)}`, `${x.sign.key}: ${lit(value < 0 ? x.sign.minus[0] : x.sign.plus[0])}`])]
  return [seed([`${x.field}: ${value}`])]
}
