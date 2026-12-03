// Team management inside one organization: admins list, add and remove the people of their own organization.
// /names (id and name only) is open to every signed-in user. orgId always comes from the session, never from the body.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { body } from './_validate'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users, ROLES } from '../db/schema'
import { requireRole, requireUser, type Env } from './_guard'
import { inOrg } from './_owned'

const publicFields = { id: users.id, email: users.email, name: users.name, role: users.role, createdAt: users.createdAt }

export const teamRoutes = new Hono<Env>()
  // Names of the team for any signed-in user: pickers, schedules, "assigned to". Registered before the
  // admin-only line below, with its own requireUser; e-mails and roles stay admin-only.
  .get('/names', requireUser, (c) => c.json(db.select({ id: users.id, name: users.name }).from(users).where(inOrg(c.get('user'), users.orgId)).orderBy(users.name).all()))
  .use('*', requireRole('admin'))
  .get('/', (c) => c.json(db.select(publicFields).from(users).where(inOrg(c.get('user'), users.orgId)).all()))
  .post(
    '/',
    body(z.object({ email: z.email().toLowerCase(), name: z.string().min(1), password: z.string().min(8), role: z.enum(ROLES) })),
    async (c) => {
      const { password, ...rest } = c.req.valid('json')
      if (db.select({ id: users.id }).from(users).where(eq(users.email, rest.email)).get()) {
        throw new HTTPException(409, { message: 'this email is already used' })
      }
      const user = db
        .insert(users)
        .values({ ...rest, orgId: c.get('user').orgId, passwordHash: await Bun.password.hash(password) })
        .returning(publicFields)
        .get()
      return c.json(user)
    },
  )
  .delete('/:id', (c) => {
    const id = Number(c.req.param('id'))
    if (id === c.get('user').id) throw new HTTPException(400, { message: 'you cannot remove yourself' })
    let removed
    try {
      removed = db.delete(users).where(and(eq(users.id, id), inOrg(c.get('user'), users.orgId))).returning({ id: users.id }).get()
    } catch (e) {
      if (String(e).includes('FOREIGN KEY')) throw new HTTPException(409, { message: 'this person still owns records; reassign them first' })
      throw e
    }
    if (!removed) throw new HTTPException(404, { message: 'person not found' })
    return c.json({ ok: true })
  })
