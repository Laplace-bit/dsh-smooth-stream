import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'

const requirePackage = createRequire(import.meta.url)

interface ClientBundle<T> {
  id: string
  factory: (resolve: (id: string) => unknown) => T
}

/** Run a published client factory without installing a loader on jsdom's window. */
export function loadClientBundle<T>(id: string, dependencies: Record<string, unknown>): T {
  const filename = requirePackage.resolve(`${id}/client`)
  const run = compileFunction(readFileSync(filename, 'utf8'), ['window'], { filename })
  let result: T | undefined
  function load(bundle: ClientBundle<T>): void {
    if (bundle.id !== id) throw new Error(`Expected ${id}, received ${bundle.id}`)
    result = bundle.factory(name => {
      if (!Object.hasOwn(dependencies, name)) throw new Error(`Missing ${name} for ${id}`)
      return dependencies[name]
    })
  }
  run({ __ModuleLoader__: { load } })
  if (result === undefined) throw new Error(`${id} did not register a client bundle`)
  return result
}
