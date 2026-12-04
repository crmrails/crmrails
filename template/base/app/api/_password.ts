// Password hashing for the whole app. In production: Bun's default (argon2id), slow on purpose.
// Under `bun test` and `crmrails check` (NODE_ENV=test) a cheap bcrypt is used so checks stay fast;
// verifyPassword reads either kind, so test hashes never reach a real database anyway.
const FAST = process.env.NODE_ENV === 'test'

export function hashPassword(password: string): Promise<string> {
  return FAST ? Bun.password.hash(password, { algorithm: 'bcrypt', cost: 4 }) : Bun.password.hash(password)
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash)
}
