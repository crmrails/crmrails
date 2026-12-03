// Uploaded files (photos, documents) on disk under UPLOADS_DIR (default ./uploads, git-ignored; a temp folder in tests).
//   const stored = await saveUpload(file, { area: 'tickets', maxBytes: 10 * 1024 * 1024, types: ['image/jpeg', 'image/png', 'application/pdf'] })
//   → { path, name, mime, size }: keep these in your table (path is relative to UPLOADS_DIR).
//   return sendStored(c, row.path, { name: row.name, mime: row.mime })      — in a GET that checked access first
// The type is decided by the file's first bytes (jpeg, png, webp, gif, pdf), never by its name or the browser's word;
// other types only when their extension is listed in `extensions` (they are always served as a download).
// Never serve UPLOADS_DIR statically: every file goes out through an endpoint that checked who may see it.
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { HTTPException } from 'hono/http-exception'

export const UPLOADS_DIR = resolve(process.env.UPLOADS_DIR ?? (process.env.NODE_ENV === 'test' ? join(tmpdir(), `crmrails-uploads-${process.pid}`) : 'uploads'))

const startsWith = (b: Uint8Array, bytes: number[], at = 0) => bytes.every((x, i) => b[at + i] === x)
const ascii = (s: string) => [...s].map((ch) => ch.charCodeAt(0))

/** Known types: how to recognise them by their first bytes, and the extension they are stored with. */
const KNOWN: Record<string, { test: (b: Uint8Array) => boolean; ext: string }> = {
  'image/jpeg': { test: (b) => startsWith(b, [0xff, 0xd8, 0xff]), ext: '.jpg' },
  'image/png': { test: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ext: '.png' },
  'image/webp': { test: (b) => startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8), ext: '.webp' },
  'image/gif': { test: (b) => startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a')), ext: '.gif' },
  'application/pdf': { test: (b) => startsWith(b, ascii('%PDF-')), ext: '.pdf' },
}
const BY_EXTENSION: Record<string, string> = { '.txt': 'text/plain', '.csv': 'text/csv' }

export type Stored = { path: string; name: string; mime: string; size: number }

export async function saveUpload(
  file: File,
  { area, maxBytes, types, extensions = [] }: { area: string; maxBytes: number; types: string[]; extensions?: string[] },
): Promise<Stored> {
  if (!/^[a-z0-9-]+$/.test(area)) throw new Error(`area "${area}": use lowercase letters, digits and -`)
  if (file.size > maxBytes) throw new HTTPException(413, { message: `${file.name} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB` })
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length > maxBytes) throw new HTTPException(413, { message: `${file.name} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB` })
  const sniffed = Object.entries(KNOWN).find(([, k]) => k.test(bytes))?.[0]
  const ext = extname(file.name).toLowerCase()
  let mime: string
  let storedExt: string
  if (sniffed && types.includes(sniffed)) {
    mime = sniffed
    storedExt = KNOWN[sniffed].ext
  } else if (!sniffed && extensions.includes(ext)) {
    mime = BY_EXTENSION[ext] ?? 'application/octet-stream'
    storedExt = ext
  } else {
    throw new HTTPException(415, { message: `${file.name}: only ${[...types.map((t) => KNOWN[t]?.ext ?? t), ...extensions].join(', ')} files are accepted` })
  }
  const path = `${area}/${crypto.randomUUID()}${storedExt}`
  const full = join(UPLOADS_DIR, path)
  mkdirSync(dirname(full), { recursive: true })
  await Bun.write(full, bytes)
  const name = file.name.replace(/[\\/\0\r\n"]/g, '_').slice(-200) || `file${storedExt}`
  return { path, name, mime, size: bytes.length }
}

/** Absolute path inside UPLOADS_DIR, or null for anything that points outside it. */
function inside(path: string) {
  const full = resolve(UPLOADS_DIR, path)
  return full.startsWith(UPLOADS_DIR + sep) ? full : null
}

/**
 * Send a stored file. Call it only after checking that the user may see the record it belongs to.
 * Images may be shown inline; everything else downloads. nosniff stops the browser from guessing a type.
 */
export function sendStored(_c: unknown, path: string, { name, mime, inline = false, cache }: { name: string; mime: string; inline?: boolean; cache?: string }) {
  const full = inside(path)
  if (!full || !existsSync(full)) throw new HTTPException(404, { message: 'file not found' })
  const show = inline && mime.startsWith('image/')
  const headers: Record<string, string> = {
    'content-type': mime,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; img-src 'self'; sandbox",
    'content-disposition': `${show ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
  }
  if (cache) headers['cache-control'] = cache
  return new Response(Bun.file(full), { headers })
}

/** Delete a stored file (after its row is deleted). Paths outside UPLOADS_DIR are ignored. */
export function removeStored(path: string) {
  const full = inside(path)
  if (full) rmSync(full, { force: true })
}
