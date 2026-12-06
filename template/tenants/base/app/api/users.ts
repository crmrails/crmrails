// Team management inside one organization: admins list the people of their own organization, invite people into it
// by e-mail, change their role and remove them (each written to the Activity log, app/api/_events.ts). /names (id and name only) is open to every signed-in user. orgId always comes from the
// session, never from the body. An invited person sets their own password from a one-time link (POST /api/auth/accept-invite).
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { body } from './_validate'
import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import { db, isForeignKeyError } from '../db/client'
import { invites, organizations, users, ROLES } from '../db/schema'
import { requireRole, requireUser, type Env } from './_guard'
import { inOrg } from './_owned'
import { sendMail } from './_mail'
import { INVITE_MS, appLink, newToken } from './_signin'
import { t } from '../i18n'
import { logEvent, onlyFor } from './_events'

const publicFields = { id: users.id, email: users.email, name: users.name, role: users.role, twoFactor: users.totpOn, createdAt: users.createdAt }
const inviteFields = { id: invites.id, email: invites.email, name: invites.name, role: invites.role, expiresAt: invites.expiresAt, createdAt: invites.createdAt }

export const teamRoutes = new Hono<Env>()
  // Names of the team for any signed-in user: pickers, schedules, "assigned to". Registered before the
  // admin-only line below, with its own requireUser; e-mails and roles stay admin-only.
  .get('/names', requireUser, async (c) => c.json(await db.select({ id: users.id, name: users.name }).from(users).where(inOrg(c.get('user'), users.orgId)).orderBy(users.name)))
  .use('*', requireRole('admin'))
  .get('/', async (c) => c.json(await db.select(publicFields).from(users).where(inOrg(c.get('user'), users.orgId))))
  // Invites of this organization nobody has used yet and that have not expired.
  .get('/invites', async (c) =>
    c.json(
      await db
        .select(inviteFields)
        .from(invites)
        .where(and(inOrg(c.get('user'), invites.orgId), isNull(invites.usedAt), gt(invites.expiresAt, new Date())))
        .orderBy(desc(invites.createdAt)),
    ),
  )
  // Invite a person into this organization: an e-mail with a link (7 days, works once) where they set their password.
  // The answer carries the same link, so the admin can pass it on when e-mail is not set up. A new invite to the same
  // address replaces this organization's old one.
  .post('/invites', body(z.object({ email: z.email().toLowerCase(), name: z.string().trim().min(1), role: z.enum(ROLES) })), async (c) => {
    const data = c.req.valid('json')
    const me = c.get('user')
    if ((await db.select({ id: users.id }).from(users).where(eq(users.email, data.email))).length) {
      throw new HTTPException(409, { message: 'this email is already used' })
    }
    await db.delete(invites).where(and(inOrg(me, invites.orgId), eq(invites.email, data.email), isNull(invites.usedAt)))
    const { token, tokenHash } = newToken()
    const [invite] = await db
      .insert(invites)
      .values({ ...data, orgId: me.orgId, tokenHash, invitedBy: me.id, expiresAt: new Date(Date.now() + INVITE_MS) })
      .returning(inviteFields)
    const organization = (await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, me.orgId)))[0]?.name ?? ''
    const link = appLink(`/invite/${token}`)
    await sendMail({
      to: data.email,
      subject: t('You are invited to {app}', { app: organization }),
      text: t('Hello, {name}. {who} invited you to {organization}. To set your password and sign in, open this link within 7 days: {link}', { name: data.name, who: me.name, organization, link }),
    })
    // The e-mail only for readers who may see the team's e-mails (onlyFor in ./_events).
    await logEvent(me, 'invite', invite.id, 'created', onlyFor('users', t('Invited {name} ({email}) as {role}', { name: data.name, email: data.email, role: t(data.role) }), t('Invited {name} as {role}', { name: data.name, role: t(data.role) })))
    return c.json({ ...invite, link })
  })
  .delete('/invites/:id', async (c) => {
    const [removed] = await db
      .delete(invites)
      .where(and(eq(invites.id, Number(c.req.param('id'))), inOrg(c.get('user'), invites.orgId)))
      .returning({ id: invites.id })
    if (!removed) throw new HTTPException(404, { message: 'invite not found' })
    return c.json({ ok: true })
  })
  // Change a person's role: never one's own (another admin does it). The check that the one changing it is still an admin
  // and the change are one transaction, which runs alone: two admins demoting each other at once leave one admin, so the
  // organization always keeps one.
  .patch('/:id', body(z.object({ role: z.enum(ROLES) })), async (c) => {
    const me = c.get('user')
    const id = Number(c.req.param('id'))
    const { role } = c.req.valid('json')
    if (id === me.id) throw new HTTPException(400, { message: 'you cannot change your own role' })
    const person = await db.transaction(async (tx) => {
      const [still] = await tx.select({ role: users.role }).from(users).where(and(eq(users.id, me.id), inOrg(me, users.orgId)))
      if (still?.role !== 'admin') throw new HTTPException(403, { message: 'only an admin changes roles' })
      const [found] = await tx.select({ id: users.id, name: users.name, role: users.role }).from(users).where(and(eq(users.id, id), inOrg(me, users.orgId)))
      if (!found) throw new HTTPException(404, { message: 'person not found' })
      if (found.role !== role) await tx.update(users).set({ role }).where(and(eq(users.id, id), inOrg(me, users.orgId)))
      return found
    })
    if (person.role !== role) await logEvent(me, 'user', id, 'updated', t('Changed the role of {name}: {from} → {to}', { name: person.name, from: t(person.role), to: t(role) }))
    return c.json({ ...person, role })
  })
  .delete('/:id', async (c) => {
    const me = c.get('user')
    const id = Number(c.req.param('id'))
    if (id === me.id) throw new HTTPException(400, { message: 'you cannot remove yourself' })
    let removed
    try {
      // As with roles: the one removing is still an admin when the row goes (two admins removing each other leave one).
      removed = await db.transaction(async (tx) => {
        const [still] = await tx.select({ role: users.role }).from(users).where(and(eq(users.id, me.id), inOrg(me, users.orgId)))
        if (still?.role !== 'admin') throw new HTTPException(403, { message: 'only an admin removes people' })
        return (await tx.delete(users).where(and(eq(users.id, id), inOrg(me, users.orgId))).returning({ id: users.id, name: users.name, email: users.email }))[0]
      })
    } catch (e) {
      if (isForeignKeyError(e)) throw new HTTPException(409, { message: 'this person still owns records; reassign them first' })
      throw e
    }
    if (!removed) throw new HTTPException(404, { message: 'person not found' })
    await logEvent(c.get('user'), 'user', id, 'deleted', onlyFor('users', t('Removed {name} ({email}) from the team', { name: removed.name, email: removed.email }), t('Removed {name} from the team', { name: removed.name })))
    return c.json({ ok: true })
  })
