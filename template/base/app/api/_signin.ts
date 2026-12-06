// Sign-in helpers for auth.ts, account.ts and users.ts (recipe: bunx crmrails help signin).
//   const token = await issueToken(user.id, 'reset', RESET_MS)   — a one-time link token; only its hash is stored
//   appLink(`/reset/${token}`)                             — APP_URL + '/#/reset/…', for e-mails
//   await takeToken('reset', token)                              — the token's row, once; null when unknown, used or expired
//   endSessions(userId, keepSid?)                          — sign the person out everywhere (except this session)
//   secondFactorOk(user, code)                             — a code from the authenticator app or a recovery code, each once
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq, gt, isNull, lt, ne, or } from 'drizzle-orm'
import { db } from '../db/client'
import { authTokens, sessions, users, type TokenPurpose } from '../db/schema'
import { verifyPassword } from './_password'

export const RESET_MS = 30 * 60_000
export const VERIFY_MS = 24 * 3600_000
export const INVITE_MS = 7 * 24 * 3600_000

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** A random token for a link, and the hash to store. */
export function newToken() {
  const token = randomBytes(32).toString('base64url')
  return { token, tokenHash: hashToken(token) }
}

/** A link into the app for an e-mail. Set APP_URL (https://crm.example.com) on the server; without it links point at localhost. */
export function appLink(path: string) {
  const base = (process.env.APP_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, '')
  return `${base}/#${path}`
}

/** A new one-time token for this person; older unused ones of the same purpose stop working. */
export async function issueToken(userId: number, purpose: TokenPurpose, validMs: number) {
  const { token, tokenHash } = newToken()
  await db.delete(authTokens).where(and(eq(authTokens.userId, userId), eq(authTokens.purpose, purpose), isNull(authTokens.usedAt)))
  await db.insert(authTokens).values({ userId, purpose, tokenHash, expiresAt: new Date(Date.now() + validMs) })
  return token
}

/** Uses up a token: its row when it is known, unused and not expired, else null. One update, so two requests cannot both use it. */
export async function takeToken(purpose: TokenPurpose, token: string) {
  const now = new Date()
  const [row] = await db
    .update(authTokens)
    .set({ usedAt: now })
    .where(and(eq(authTokens.tokenHash, hashToken(token)), eq(authTokens.purpose, purpose), isNull(authTokens.usedAt), gt(authTokens.expiresAt, now)))
    .returning()
  return row ?? null
}

/** Signs the person out on every device, except the session `keepSid` when given. */
export async function endSessions(userId: number, keepSid?: string) {
  await db.delete(sessions).where(keepSid ? and(eq(sessions.userId, userId), ne(sessions.id, hashToken(keepSid))) : eq(sessions.userId, userId))
}

/** verifyPassword (./_password) that answers false (instead of throwing) for a malformed hash. */
export async function passwordOk(password: string, hash: string) {
  try {
    return await verifyPassword(password, hash)
  } catch {
    return false
  }
}

// ---- two-factor sign-in: TOTP (RFC 6238, SHA-1, 6 digits, 30 s), what Google Authenticator and others use ----
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32(bytes: Uint8Array) {
  let bits = 0
  let value = 0
  let out = ''
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

function unbase32(text: string) {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of text.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | BASE32.indexOf(ch)
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export const newTotpSecret = () => base32(randomBytes(20))
export const totpStep = (ms = Date.now()) => Math.floor(ms / 30_000)

/** The 6-digit code of `secret` for one 30-second time step. */
export function totpCode(secret: string, step: number) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', unbase32(secret)).update(counter).digest()
  const at = mac[mac.length - 1] & 15
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** The time step `code` belongs to (now, or 30 s either side), later than `lastStep`; null when it matches none. */
export function totpMatch(secret: string, code: string, lastStep: number | null) {
  const now = totpStep()
  for (const step of [now - 1, now, now + 1]) if (step > (lastStep ?? -1) && same(totpCode(secret, step), code)) return step
  return null
}

/** The link an authenticator app reads (as a QR code or pasted): otpauth://totp/… */
export function totpUri(secret: string, account: string, issuer: string) {
  return `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
}

const recoveryHash = (code: string) => hashToken(code.replace(/[\s-]/g, '').toLowerCase())

/** Ten recovery codes to show once, and their hashes to store. */
export function newRecoveryCodes() {
  const codes = Array.from({ length: 10 }, () => base32(randomBytes(5)).toLowerCase().replace(/^(.{4})/, '$1-'))
  return { codes, hashes: codes.map(recoveryHash) }
}

type TwoFactorUser = { id: number; totpSecret: string | null; totpLastStep: number | null; recoveryCodes: string[] | null }

/** The second step of signing in: a code from the app (not one used before) or an unused recovery code, which is then used up. */
export async function secondFactorOk(user: TwoFactorUser, code: string) {
  const digits = code.replace(/\s/g, '')
  if (/^\d{6}$/.test(digits)) {
    const step = user.totpSecret ? totpMatch(user.totpSecret, digits, user.totpLastStep) : null
    if (step === null) return false
    // Only if no later code was used meanwhile: the same code in two parallel requests signs in once.
    const moved = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
      .returning({ id: users.id })
    return moved.length > 0
  }
  const hash = recoveryHash(code)
  if (!user.recoveryCodes?.includes(hash)) return false
  await db
    .update(users)
    .set({ recoveryCodes: user.recoveryCodes.filter((h) => h !== hash) })
    .where(eq(users.id, user.id))
  return true
}
