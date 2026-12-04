#!/usr/bin/env node
// A fake S3-compatible storage for the smoke test of off-server backups (not copied into apps). Path-style requests
// (/<bucket>/<key>) as R2, B2 and MinIO take them:
//   PUT /<bucket>/<key>                         store the body (x-amz-content-sha256 must be the body's SHA-256)
//   GET /<bucket>/<key>                         the body, or 404 NoSuchKey
//   DELETE /<bucket>/<key>                      204
//   GET /<bucket>?list-type=2&prefix=p[&continuation-token=t]   ListObjectsV2 XML, 2 keys per page (to test paging)
// Every request must carry a valid AWS Signature V4 for FAKE_S3_KEY / FAKE_S3_SECRET, region FAKE_S3_REGION (default auto),
// checked here with node:crypto, independently of the app's deploy/s3.ts; else 403 SignatureDoesNotMatch.
// Objects are files under FAKE_S3_DIR/<bucket>/<key>. GET /_stats → counts per method and the rejected requests.
// Usage: FAKE_S3_DIR=... node scripts/fake-s3.mjs <port>
import { createServer } from 'node:http'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const port = Number(process.argv[2] ?? 4020)
const KEY = process.env.FAKE_S3_KEY ?? 'fake-key-id'
const SECRET = process.env.FAKE_S3_SECRET ?? 'fake-secret'
const REGION = process.env.FAKE_S3_REGION ?? 'auto'
const DIR = process.env.FAKE_S3_DIR ?? join(process.cwd(), 'fake-s3')
const stats = { PUT: 0, GET: 0, DELETE: 0, LIST: 0, rejected: [] }

const sha = (b) => createHash('sha256').update(b).digest('hex')
const hmac = (k, d) => createHmac('sha256', k).update(d).digest()
const uri = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

/** Why the request's signature is not valid, or null. */
function badSignature(req, body) {
  const auth = req.headers.authorization ?? ''
  const m = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/)
  if (!m) return 'no AWS4-HMAC-SHA256 authorization'
  const [, key, day, region, signed, signature] = m
  if (key !== KEY) return 'InvalidAccessKeyId'
  if (region !== REGION) return `region ${region}, expected ${REGION}`
  const amzDate = req.headers['x-amz-date'] ?? ''
  if (!amzDate.startsWith(day)) return 'x-amz-date does not match the credential day'
  if (Math.abs(Date.parse(amzDate.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')) - Date.now()) > 15 * 60_000) return 'RequestTimeTooSkewed'
  if (req.headers['x-amz-content-sha256'] !== sha(body)) return 'XAmzContentSHA256Mismatch'
  const names = signed.split(';')
  if (!names.includes('host') || !names.includes('x-amz-date')) return 'host and x-amz-date must be signed'
  const url = new URL(req.url, 'http://x')
  const query = [...url.searchParams.entries()].map(([k, v]) => [uri(k), uri(v)]).sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&')
  const canonical = [req.method, url.pathname, query, names.map((n) => `${n}:${String(req.headers[n] ?? '').trim()}\n`).join(''), signed, req.headers['x-amz-content-sha256']].join('\n')
  const scope = `${day}/${region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n')
  const k = hmac(hmac(hmac(hmac(`AWS4${SECRET}`, day), region), 's3'), 'aws4_request')
  return createHmac('sha256', k).update(toSign).digest('hex') === signature ? null : 'SignatureDoesNotMatch'
}

const xml = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/xml' })
  res.end(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`)
}
const error = (res, status, code) => xml(res, status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`)

function listKeys(bucketDir) {
  if (!existsSync(bucketDir)) return []
  const out = []
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(relative(bucketDir, p).split('\\').join('/'))
    }
  }
  walk(bucketDir)
  return out.sort()
}

createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/_stats') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(stats))
    }
    const why = badSignature(req, body)
    if (why) {
      stats.rejected.push(`${req.method} ${url.pathname}: ${why}`)
      return error(res, 403, why.includes(' ') ? 'SignatureDoesNotMatch' : why)
    }
    const [, bucket, ...rest] = url.pathname.split('/')
    const key = rest.map(decodeURIComponent).join('/')
    const bucketDir = join(DIR, decodeURIComponent(bucket))
    const file = join(bucketDir, key)
    if (!key && req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      stats.LIST++
      const prefix = url.searchParams.get('prefix') ?? ''
      const keys = listKeys(bucketDir).filter((k) => k.startsWith(prefix))
      const start = Number(url.searchParams.get('continuation-token') ?? 0)
      const page = keys.slice(start, start + 2)
      const more = start + 2 < keys.length
      return xml(res, 200, `<ListBucketResult><Name>${bucket}</Name><Prefix>${prefix}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ''}${page.map((k) => `<Contents><Key>${k}</Key><Size>${statSync(join(bucketDir, k)).size}</Size><LastModified>${statSync(join(bucketDir, k)).mtime.toISOString()}</LastModified></Contents>`).join('')}</ListBucketResult>`)
    }
    if (!key || key.split('/').includes('..')) return error(res, 400, 'InvalidRequest')
    if (req.method === 'PUT') {
      stats.PUT++
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, body)
      res.writeHead(200, { etag: `"${sha(body).slice(0, 32)}"` })
      return res.end()
    }
    if (req.method === 'GET') {
      stats.GET++
      if (!existsSync(file)) return error(res, 404, 'NoSuchKey')
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      return res.end(readFileSync(file))
    }
    if (req.method === 'DELETE') {
      stats.DELETE++
      rmSync(file, { force: true })
      res.writeHead(204)
      return res.end()
    }
    error(res, 405, 'MethodNotAllowed')
  })
}).listen(port, '127.0.0.1')
