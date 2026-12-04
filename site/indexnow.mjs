#!/usr/bin/env node
// Tells IndexNow (Bing, Yandex, Seznam, Naver…) that the pages of crmrails.com changed.
// Run by hand after a deploy whose image was built with the same key:
//   INDEXNOW_KEY=<32 hex> node site/indexnow.mjs            # URLs from site/dist/sitemap.xml
//   INDEXNOW_KEY=<32 hex> node site/indexnow.mjs --dry-run  # print the request only
// The key file https://crmrails.com/<key>.txt must already answer with the key (docker build --build-arg INDEXNOW_KEY=…).
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOST = 'crmrails.com'
const key = process.env.INDEXNOW_KEY ?? ''
if (!/^[a-f0-9]{32}$/i.test(key)) {
  console.error('set INDEXNOW_KEY to the 32-hex key the site was built with')
  process.exit(1)
}
const sitemap = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'dist', 'sitemap.xml'), 'utf8')
const urlList = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
const body = { host: HOST, key, keyLocation: `https://${HOST}/${key}.txt`, urlList }

if (process.argv.includes('--dry-run')) {
  console.log(JSON.stringify({ ...body, key: '<INDEXNOW_KEY>', keyLocation: `https://${HOST}/<INDEXNOW_KEY>.txt` }, null, 2))
  process.exit(0)
}
const check = await fetch(body.keyLocation)
if (!check.ok || (await check.text()).trim() !== key) {
  console.error(`${body.keyLocation} does not answer with the key; deploy an image built with --build-arg INDEXNOW_KEY first`)
  process.exit(1)
}
const res = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify(body),
})
console.log(`IndexNow: ${res.status} ${res.statusText} for ${urlList.length} URLs`)
process.exit(res.ok ? 0 : 1)
