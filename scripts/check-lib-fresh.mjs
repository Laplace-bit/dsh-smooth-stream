#!/usr/bin/env node
/**
 * Guard: the dsh host serves lib/ from this working tree through a
 * boot-time-rev'd bundle URL — a stale lib means the host silently runs old
 * engine code no matter what the source says. Exit 1 when lib/ is older than
 * the newest client source file, with the fix command.
 */
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
for (const component of ['smooth-stream', 'smooth-cursor', 'smooth-bubble']) {
  const directory = join(root, 'components', component)
  const sourceDirectory = join(directory, 'src')
  const newestSource = Math.max(
    statSync(join(root, 'tsdown.config.ts')).mtimeMs,
    ...[sourceDirectory, join(root, 'shared'), join(root, 'build')].flatMap(source =>
      readdirSync(source, { recursive: true })
        .filter(file => /\.(?:ts|tsx|css)$/.test(file))
        .map(file => statSync(join(source, file)).mtimeMs)),
  )
  for (const artifact of ['index.js', 'client.js']) {
    let artifactTime = 0
    try {
      artifactTime = statSync(join(directory, 'lib', artifact)).mtimeMs
    } catch {
      console.error(`✗ components/${component}/lib/${artifact} missing — run: pnpm build`)
      process.exitCode = 1
      continue
    }
    if (artifactTime + 1000 < newestSource) {
      console.error(`✗ components/${component}/lib/${artifact} is stale — run: pnpm build, then reload the component.`)
      process.exitCode = 1
    }
  }
}
if (!process.exitCode) console.log('✓ All component bundles are fresh.')
