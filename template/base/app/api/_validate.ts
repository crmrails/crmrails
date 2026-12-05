// Input validation for endpoints. Usage:
//   .post('/', body(z.object({ name: z.string().min(1) })), (c) => { const data = c.req.valid('json'); ... })
//   .get('/', query(z.object({ q: z.string().optional() })), (c) => { const { q } = c.req.valid('query'); ... })
// Invalid input becomes a 400 with a readable message like "email: Invalid email address", in the app's language.
import { zValidator } from '@hono/zod-validator'
import { HTTPException } from 'hono/http-exception'
import { z, type ZodType } from 'zod'
import { LANG } from '../i18n'

z.config(z.locales[LANG === 'pt' ? 'ptBR' : LANG]())

function fail(issues: { path: PropertyKey[]; message: string }[]): never {
  throw new HTTPException(400, { message: issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ') })
}

export const body = <T extends ZodType>(schema: T) =>
  zValidator('json', schema, (r) => {
    if (!r.success) fail(r.error.issues)
  })

export const query = <T extends ZodType>(schema: T) =>
  zValidator('query', schema, (r) => {
    if (!r.success) fail(r.error.issues)
  })
