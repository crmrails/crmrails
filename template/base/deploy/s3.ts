// Backups off the server: a bucket in any S3-compatible storage (Cloudflare R2, Backblaze B2, AWS S3, MinIO), over
// fetch with AWS Signature Version 4; no SDK. deploy/backup.ts copies each backup there, deploy/restore.ts fetches one.
// Settings (environment; on a server they go in .env.production, which ship uploads):
//   BACKUP_S3_BUCKET                     the bucket; without it backups stay on the server only
//   BACKUP_S3_ENDPOINT                   https://<account id>.r2.cloudflarestorage.com (R2), https://s3.<region>.backblazeb2.com (B2),
//                                        https://s3.<region>.amazonaws.com (AWS)
//   BACKUP_S3_REGION                     auto (R2, the default), the region of B2 or AWS (us-west-004, eu-central-1)
//   BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY   a key that may only read and write this bucket
//   BACKUP_S3_PREFIX                     the folder in the bucket, default <app name>/
//   BACKUP_S3_KEEP                       newest daily copies of each kind kept in the bucket, default 30
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type S3 = { endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string; prefix: string; keep: number }
export type S3Object = { name: string; size: number; modified: string }

function appName() {
  try {
    return String(JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')).name || 'app')
  } catch {
    return 'app'
  }
}

/** The bucket from the environment, or null when BACKUP_S3_BUCKET is not set. */
export function s3FromEnv(env: Record<string, string | undefined> = process.env): S3 | null {
  if (!env.BACKUP_S3_BUCKET) return null
  const missing = ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_SECRET_ACCESS_KEY'].filter((k) => !env[k])
  if (missing.length) throw new Error(`BACKUP_S3_BUCKET is set, but ${missing.join(', ')} not: set them next to it`)
  let prefix = env.BACKUP_S3_PREFIX ?? `${appName()}/`
  if (prefix && !prefix.endsWith('/')) prefix += '/'
  return {
    endpoint: env.BACKUP_S3_ENDPOINT!.replace(/\/+$/, ''),
    bucket: env.BACKUP_S3_BUCKET,
    region: env.BACKUP_S3_REGION || 'auto',
    accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID!,
    secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY!,
    prefix,
    keep: Math.max(1, Number(env.BACKUP_S3_KEEP ?? 30)),
  }
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
/** RFC 3986 encoding, as Signature V4 wants it. */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

type SignInput = { method: string; url: string; headers?: Record<string, string>; body?: Uint8Array | string; region: string; accessKeyId: string; secretAccessKey: string; now?: Date }

/** The headers of a request signed with AWS Signature Version 4 (service s3). The URL's path must be encoded already. */
export function signRequest({ method, url, headers = {}, body = '', region, accessKeyId, secretAccessKey, now = new Date() }: SignInput): Record<string, string> {
  const u = new URL(url)
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const day = amzDate.slice(0, 8)
  const all: Record<string, string> = { host: u.host, 'x-amz-content-sha256': sha256(body), 'x-amz-date': amzDate }
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = String(v).trim()
  const names = Object.keys(all).sort()
  const query = [...u.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const canonical = [method, u.pathname, query, names.map((n) => `${n}:${all[n]}\n`).join(''), names.join(';'), all['x-amz-content-sha256']].join('\n')
  const scope = `${day}/${region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  const { host: _host, ...rest } = all
  return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` }
}

/** One request to the bucket; `name` is the file name under the prefix. */
async function call(s3: S3, method: string, name: string | null, { body, query }: { body?: Uint8Array<ArrayBuffer>; query?: Record<string, string> } = {}) {
  const key = name === null ? '' : `/${(s3.prefix + name).split('/').map(enc).join('/')}`
  const url = new URL(`${s3.endpoint}/${enc(s3.bucket)}${key}`)
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v)
  const headers = signRequest({ method, url: url.toString(), body: body ?? '', region: s3.region, accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey })
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(10 * 60_000) })
  if (!res.ok && !(method === 'GET' && res.status === 404)) {
    const text = await res.text()
    const code = text.match(/<Code>([^<]+)<\/Code>/)?.[1]
    throw new Error(`${method} s3://${s3.bucket}/${s3.prefix}${name ?? ''} answered ${res.status}${code ? ` ${code}` : ''}`)
  }
  return res
}

export async function putObject(s3: S3, name: string, body: Uint8Array<ArrayBuffer>) {
  await call(s3, 'PUT', name, { body })
}

/** The file's bytes, or null when the bucket has no such file. */
export async function getObject(s3: S3, name: string): Promise<Uint8Array | null> {
  const res = await call(s3, 'GET', name)
  return res.status === 404 ? null : new Uint8Array(await res.arrayBuffer())
}

export async function deleteObject(s3: S3, name: string) {
  await call(s3, 'DELETE', name)
}

/** Every file under the prefix (ListObjectsV2, page by page), names without the prefix, sorted by name. */
export async function listObjects(s3: S3): Promise<S3Object[]> {
  const out: S3Object[] = []
  let token: string | null = null
  do {
    const query: Record<string, string> = { 'list-type': '2', prefix: s3.prefix }
    if (token) query['continuation-token'] = token
    const xml = await (await call(s3, 'GET', null, { query })).text()
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const tag = (t: string) => m[1].match(new RegExp(`<${t}>([^<]*)</${t}>`))?.[1] ?? ''
      out.push({ name: tag('Key').slice(s3.prefix.length), size: Number(tag('Size')), modified: tag('LastModified') })
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? (xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] ?? null) : null
  } while (token)
  return out.sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** Copy files to the bucket, then keep the newest copies of each kind there. Answers one line for the log. */
export async function sendOffsite(s3: S3, files: string[]) {
  for (const file of files) await putObject(s3, file.split('/').pop()!, new Uint8Array(await Bun.file(file).arrayBuffer()))
  const names = (await listObjects(s3)).map((o) => o.name)
  const removed: string[] = []
  for (const [prefix, keep] of [
    ['db-', s3.keep],
    ['uploads-', s3.keep],
    ['pre-', 10],
  ] as const) {
    const kind = names.filter((n) => n.startsWith(prefix)).sort()
    for (const old of kind.slice(0, Math.max(0, kind.length - keep))) {
      await deleteObject(s3, old)
      removed.push(old)
    }
  }
  return `offsite: ${files.length} file(s) copied to s3://${s3.bucket}/${s3.prefix}${removed.length ? `, ${removed.length} old one(s) removed` : ''}`
}
