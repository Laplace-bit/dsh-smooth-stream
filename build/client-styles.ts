import { basename, resolve } from 'node:path'
import { transform } from 'lightningcss'

export function compileClientStyles(packageId: string, filename: string, source: Buffer): {
  css: string
  classMap: Record<string, string>
} {
  const result = transform({
    filename,
    code: source,
    cssModules: { pattern: '[hash]_[local]' },
    minify: true,
  })
  const classMap: Record<string, string> = {}
  for (const [local, exported] of Object.entries(result.exports ?? {})) classMap[local] = exported.name
  let css = result.code.toString()
  if (packageId === 'dsh-smooth-output') {
    const legacy = transform({
      filename: resolve('src/client', basename(filename)),
      code: source,
      cssModules: { pattern: '[hash]_[local]' },
      minify: true,
    })
    css += `\n${legacy.code.toString()}`
  }
  return { css, classMap }
}
