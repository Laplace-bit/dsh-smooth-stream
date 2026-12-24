#!/usr/bin/env node
/**
 * Guard: the client bundle keeps `react`, the Harness slot/primitives/attachment
 * modules, and the probed kernel stores EXTERNAL, so every member it reads must
 * exist in whatever Harness build actually serves those modules. A renamed
 * export (e.g. the `IconXxx14` -> `IconXxxRegular` icon rename) is `undefined`
 * at render time, and a thrown render retires the slot entry instead of failing
 * loudly.
 *
 * usage: node scripts/check-external-exports.mjs [--bundle lib/client.js] [--harness <dsh dist dir>]
 */
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(join(root, 'package.json'))
const args = process.argv.slice(2)
const readFlag = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}

const bundlePath = readFlag('--bundle', join(root, 'components/smooth-stream/lib/client.js'))
const harnessRoot = readFlag(
  '--harness',
  process.env.DSH_HARNESS_ROOT
  ?? join(process.env.APPDATA ?? '', 'npm/node_modules/@deepseek-ai/dsh/node_modules'),
)

if (!existsSync(bundlePath)) {
  console.error(`✗ bundle missing: ${bundlePath} — run: pnpm build`)
  process.exit(1)
}
const source = readFileSync(bundlePath, 'utf8')

/** alias -> module specifier, from the bundle's synthetic `require` table. */
const requires = new Map()
for (const match of source.matchAll(/let\s+(\w+)\s*=\s*require\("([^"]+)"\)/g)) {
  requires.set(match[1], match[2])
}

/** module specifier -> set of member names the bundle reads off it. */
const members = new Map()
for (const match of source.matchAll(/(\w+)\.([A-Za-z_$][\w$]*)/g)) {
  const [, alias, member] = match
  const specifier = requires.get(alias)
  if (specifier === undefined) continue
  if (!members.has(specifier)) members.set(specifier, new Set())
  members.get(specifier).add(member)
}

function resolvePackageDir(specifier) {
  const parts = specifier.split('/')
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  const candidates = [join(harnessRoot, name), join(root, 'node_modules', name)]
  return candidates.find(candidate => existsSync(join(candidate, 'package.json')))
}

/** Package name and subpath of one specifier (`react/jsx-runtime` -> jsx-runtime). */
function splitSpecifier(specifier) {
  const parts = specifier.split('/')
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  return { name, subpath: specifier.slice(name.length + 1) }
}

/** Resolve one specifier to the file its package publishes for it. */
function entryFile(packageDir, subpath, manifest) {
  const key = subpath === '' ? '.' : `./${subpath}`
  const target = manifest.exports?.[key]
  const resolved = typeof target === 'string'
    ? target
    : (target?.default ?? (subpath === '' ? manifest.main : undefined))
  if (typeof resolved === 'string') return join(packageDir, resolved)
  return subpath === '' ? undefined : join(packageDir, `${subpath}.js`)
}

/** Export names of one installed package, from its built entry and its types. */
function exportNames(packageDir, specifier) {
  const names = new Set()
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  const { subpath } = splitSpecifier(specifier)
  const main = entryFile(packageDir, subpath, manifest)
  const files = []
  if (main !== undefined && existsSync(main)) files.push(main)
  const types = subpath === ''
    ? join(packageDir, 'lib/types/index.d.ts')
    : join(packageDir, `lib/types/${subpath}.d.ts`)
  if (existsSync(types)) files.push(types)
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/export\s*\{([^}]*)\}/g)) {
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim()
        if (name) names.add(name)
      }
    }
    for (const match of text.matchAll(/export\s+(?:declare\s+)?(?:const|function|class)\s+(\w+)/g)) {
      names.add(match[1])
    }
  }
  if (names.size === 0 && main !== undefined && existsSync(main)) {
    // A CommonJS entry re-exports through `module.exports = …`, so its names
    // are invisible to the static scan; ask Node rather than skipping the
    // module, or the files that matter most would be the ones never checked.
    try {
      for (const name of Object.keys(require(main))) names.add(name)
    } catch {}
  }
  return names
}

let failures = 0
const rows = []
for (const [specifier, used] of [...members].sort()) {
  const packageDir = resolvePackageDir(specifier)
  if (packageDir === undefined) {
    rows.push([specifier, 'package not installed', ''])
    continue
  }
  const available = exportNames(packageDir, specifier)
  const missing = [...used].filter(name => !available.has(name)).sort()
  if (missing.length === 0) continue
  failures += missing.length
  rows.push([specifier, missing.join(', '), packageDir.slice(harnessRoot.length + 1)])
}

if (failures === 0) {
  console.log(`✓ every external member read by ${bundlePath} exists in the installed Harness`)
  process.exit(0)
}
console.error(`✗ ${failures} member(s) read by the client bundle do not exist in the installed Harness:`)
for (const [specifier, missing, pkg] of rows) {
  console.error(`  ${specifier}${pkg === '' ? '' : ` (${pkg})`}: ${missing}`)
}
process.exit(1)
