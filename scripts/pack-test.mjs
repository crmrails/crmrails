#!/usr/bin/env node
// Release test: crmrails as a user gets it from npm, not from this checkout.
// Packs the package, installs the tarball into an empty folder, and from there runs create (plain, --example crm,
// --lang ru, --tenants), a few generators, check and try. Until the version is on npm, the new apps' dependency is
// pointed at the tarball through CRMRAILS_DEP. Run before every publish: node scripts/pack-test.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'crmrails-pack-'))
let failed = 0
const ok = (cond, what) => {
  console.log(`${cond ? '✓' : '✗'} ${what}`)
  if (!cond) failed++
}
const sh = (cmd, args, cwd, env = {}) => spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 300_000 })

try {
  execFileSync('npm', ['pack', '--silent', '--pack-destination', work], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] })
  const tgz = join(work, readdirSync(work).find((f) => f.endsWith('.tgz')))
  const files = execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).split('\n').filter(Boolean)
  ok(files.some((f) => f === 'package/bin/crmrails.mjs') && files.some((f) => f.startsWith('package/template/base/')), `the tarball holds bin/ and template/ (${files.length} files)`)
  ok(!files.some((f) => /(^|\/)(node_modules|\.env|scripts)\//.test(f.replace(/^package\//, ''))), 'the tarball holds no node_modules, .env or scripts/')
  ok(files.includes('package/template/base/gitignore'), 'the app template keeps its gitignore (npm drops files named .gitignore)')

  const inst = join(work, 'inst')
  sh('mkdir', ['-p', inst])
  sh('npm', ['init', '-y'], inst)
  const install = sh('npm', ['install', '--silent', tgz], inst)
  ok(install.status === 0, `npm install of the tarball (${install.stderr.trim().slice(0, 200)})`)

  const env = { CRMRAILS_DEP: `file:${tgz}` }
  for (const [name, flags, gen] of [
    ['plain', [], true],
    ['example', ['--example', 'crm'], false],
    ['ru', ['--lang', 'ru'], false],
    ['tenants', ['--tenants'], false],
  ]) {
    const made = sh('npx', ['crmrails', 'create', name, ...flags], inst, env)
    ok(made.status === 0, `${name}: npx crmrails create ${flags.join(' ')} (${(made.stderr || '').trim().slice(-200)})`)
    const app = join(inst, name)
    const dep = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).devDependencies.crmrails
    ok(dep === env.CRMRAILS_DEP, `${name}: the app depends on the packed crmrails, not on this checkout (${dep})`)
    if (gen) {
      for (const args of [
        ['add', 'entity', 'clients', 'name:text:required', 'phone:text'],
        ['add', 'entity', 'cars', 'make:text:required', 'vin:text:unique', '--parent', 'clients'],
      ]) {
        const r = sh('bunx', ['crmrails', ...args], app)
        ok(r.status === 0, `${name}: crmrails ${args.slice(0, 3).join(' ')} (${(r.stderr || '').trim().slice(-200)})`)
      }
      const help = sh('bunx', ['crmrails', 'help', 'booking'], app)
      ok(help.status === 0 && help.stdout.length > 200, `${name}: help topics are in the package`)
    }
    if (name === 'example') {
      // The example's contact form also creates a deal (--also): embedding it must still pass check.
      const r = sh('bunx', ['crmrails', 'add', 'embed', 'contact-us', '--allow', 'example.com'], app)
      ok(r.status === 0, `${name}: crmrails add embed on a form made with --also (${(r.stderr || '').trim().slice(-200)})`)
    }
    const check = sh('bunx', ['crmrails', 'check'], app)
    let report = {}
    try { report = JSON.parse(check.stdout) } catch {}
    ok(report.ok === true, `${name}: crmrails check (${check.stdout.slice(0, 300)}${(check.stderr || '').slice(-200)})`)
    const tried = sh('bunx', ['crmrails', 'try'], app)
    ok(tried.status === 0 && /all passed/.test(tried.stdout), `${name}: crmrails try (${tried.stdout.trim().split('\n').slice(-2).join(' | ')})`)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
