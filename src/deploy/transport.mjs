// How `crmrails ship` reaches a target. Two adapters run the same scripts (src/deploy/plan.mjs):
//   ssh    — "root@1.2.3.4": system ssh with BatchMode (key access only; crmrails never handles passwords)
//   local  — "local:/abs/path": the same scripts with sh in that folder (for trying a deploy, and for tests)
// A third, dry, only prints what the other two would run.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { UPLOAD_EXCLUDES, q } from './plan.mjs'

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new']

export function parseHost(host) {
  if (!host) throw new Error('give the server: crmrails ship init root@<ip> (or local:/absolute/folder to try it on this machine)')
  if (host.startsWith('local:')) {
    const dir = host.slice(6)
    if (!isAbsolute(dir)) throw new Error(`local: needs an absolute folder, e.g. local:/tmp/crm-test (got ${dir})`)
    return { local: true, dir }
  }
  if (!/^[\w.-]+@[\w.-]+$|^[\w.-]+$/.test(host)) throw new Error(`"${host}" is not a server address; write user@host, e.g. root@1.2.3.4`)
  return { local: false, host }
}

const authHint = (host) => `cannot log in to ${host} with an SSH key. Set up SSH key access first: the user runs ssh-copy-id ${host} (once, with the server password), then run this again.`

function sshFailed(host, r) {
  const text = `${r.stderr ?? ''}`
  if (r.error?.code === 'ENOENT') return 'ssh is not installed on this machine'
  if (r.status === 255 && /Permission denied|publickey|Host key verification|password/i.test(text)) return authHint(host)
  if (r.status === 255) return `cannot reach ${host}: ${text.trim().split('\n').pop()}`
  return null
}

export function makeTransport(target, { dry = false, print = console.log } = {}) {
  const where = parseHost(target.host)
  const tarCreate = (root) => `tar -C ${q(root)} -cf - ${UPLOAD_EXCLUDES.map((e) => `--exclude=${q(e)}`).join(' ')} .`

  if (dry) {
    const shown = where.local ? `sh -s   (in ${where.dir})` : `ssh ${SSH_OPTS.join(' ')} ${target.host} sh -s`
    return {
      describe: where.local ? `local:${where.dir}` : target.host,
      run(script, label = 'script') {
        print(`\n# ${label}: ${shown} <<'SCRIPT'\n${script}SCRIPT`)
        return { status: 0, stdout: '@@ok@@\n', stderr: '' }
      },
      upload(root, dir) {
        print(`\n# upload: COPYFILE_DISABLE=1 ${tarCreate(root)} | ${where.local ? `tar -C ${q(dir)} -xf -` : `ssh ${SSH_OPTS.join(' ')} ${target.host} ${q(`mkdir -p ${dir} && tar -C ${dir} -xf -`)}`}`)
        return { status: 0 }
      },
      writeSecret(path, _content) {
        print(`\n# write ${path} (mode 600) from .env.production — values are not printed`)
        return { status: 0 }
      },
      download(remote, local) {
        print(`\n# download ${remote} -> ${local}`)
        return { status: 0 }
      },
    }
  }

  if (where.local) {
    return {
      describe: `local:${where.dir}`,
      run(script) {
        mkdirSync(where.dir, { recursive: true })
        const r = spawnSync('sh', ['-s'], { cwd: where.dir, input: script, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
        return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
      },
      upload(root, dir) {
        mkdirSync(dir, { recursive: true })
        const r = spawnSync('sh', ['-c', `${tarCreate(root)} | tar -C ${q(dir)} -xf -`], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } })
        return { status: r.status ?? 1, stderr: r.stderr ?? '' }
      },
      writeSecret(path, content) {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, content, { mode: 0o600 })
        chmodSync(path, 0o600)
        return { status: 0 }
      },
      download(remote, local) {
        mkdirSync(dirname(local), { recursive: true })
        copyFileSync(remote, local)
        return { status: 0 }
      },
    }
  }

  const host = where.host
  const ssh = (args, opts = {}) => {
    const r = spawnSync('ssh', [...SSH_OPTS, host, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
    const why = sshFailed(host, r)
    if (why) throw new Error(why)
    return r
  }
  return {
    describe: host,
    run(script) {
      const r = ssh(['sh -s'], { input: script })
      return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    },
    upload(root, dir) {
      const remote = `mkdir -p ${q(dir)} && tar -C ${q(dir)} -xf -`
      const r = spawnSync('sh', ['-c', `${tarCreate(root)} | ssh ${SSH_OPTS.map(q).join(' ')} ${q(host)} ${q(remote)}`], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } })
      const why = sshFailed(host, r)
      if (why) throw new Error(why)
      return { status: r.status ?? 1, stderr: r.stderr ?? '' }
    },
    writeSecret(path, content) {
      const r = ssh([`umask 077 && mkdir -p ${q(dirname(path))} && cat > ${q(path)} && chmod 600 ${q(path)}`], { input: content })
      return { status: r.status ?? 1, stderr: r.stderr ?? '' }
    },
    download(remote, local) {
      mkdirSync(dirname(local), { recursive: true })
      const r = spawnSync('ssh', [...SSH_OPTS, host, `cat ${q(remote)}`], { maxBuffer: 4 * 1024 * 1024 * 1024 })
      const why = sshFailed(host, { ...r, stderr: r.stderr?.toString() })
      if (why) throw new Error(why)
      if (r.status !== 0) return { status: r.status ?? 1, stderr: r.stderr?.toString() ?? '' }
      writeFileSync(local, r.stdout)
      return { status: 0 }
    },
  }
}
