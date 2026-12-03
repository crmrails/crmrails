import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

export const FRAMEWORK_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const TEMPLATE_DIR = join(FRAMEWORK_ROOT, 'template', 'base')
// Frozen packs: the old hand-written CRM and the packs built on it. Kept, installed only with --frozen.
export const PACKS_DIR = join(FRAMEWORK_ROOT, 'frozen')
export const ACTIVITY_DIR = join(FRAMEWORK_ROOT, 'template', 'activity')
// Organizations (create --tenants / add tenants): files that replace base/ and activity/ files in a tenant app.
export const TENANTS_DIR = join(FRAMEWORK_ROOT, 'template', 'tenants')
export const RULES_DIR = join(FRAMEWORK_ROOT, 'src', 'rules')
export const VERSION = JSON.parse(readFileSync(join(FRAMEWORK_ROOT, 'package.json'), 'utf8')).version

/** True when crmrails runs from a source checkout rather than from node_modules / npx cache. */
export const RUNNING_FROM_SOURCE = !FRAMEWORK_ROOT.split(/[\\/]/).includes('node_modules')
