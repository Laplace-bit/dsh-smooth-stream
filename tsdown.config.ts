import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, resolve as resolvePath } from 'node:path'
import { defineConfig, type UserConfig } from 'tsdown'
import { compileClientStyles } from './build/client-styles.ts'

const PACKAGE_ID = 'dsh-smooth-stream'
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/**
 * Specifiers resolved from the Web shell module table. Everything else is
 * inlined so a require() the table cannot answer never reaches the browser.
 */
const CLIENT_EXTERNALS: readonly string[] = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-web-react',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-schema-form',
  '@deepseek-ai/dsh-client-runtime/client',
  // Probed at runtime by src/client/clientStore.ts across kernel generations.
  '@deepseek-ai/dsh-client-store',
]

const INLINE_SAFE = /^@deepseek-ai\/dsh-(host-apiproxy|session|llm|tools|brand)(\/|$)/
const VENDORED_LIBRARY = /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/
const GENERATED_REMOTE = /^@deepseek-ai\/dsh-[a-z0-9]+(?:-[a-z0-9]+)*\/remote$/

function sourceAssetPath(source: string, importer: string): string {
  const emitted = resolvePath(dirname(importer), source)
  if (existsSync(emitted)) return emitted
  return emitted
}

const nodeLibrary: UserConfig = {
  name: PACKAGE_ID,
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
}

function clientBundle(packageId: string, directory: string, entry: string): UserConfig {
  return {
    name: `${packageId}/client`,
    entry: { client: `${directory}/src/client/${entry}` },
    outDir: `${directory}/lib`,
    format: 'cjs',
    platform: 'browser',
    dts: false,
    sourcemap: true,
    clean: false,
    external: [...CLIENT_EXTERNALS],
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
    },
    noExternal: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
    plugins: [{
      name: 'dsh-client-bundle-purity',
      resolveId(source: string) {
        if (!source.startsWith('@deepseek-ai/')) return null
        if (CLIENT_EXTERNALS.includes(source)) return null
        if (VENDORED_LIBRARY.test(source)) return null
        if (INLINE_SAFE.test(source) || GENERATED_REMOTE.test(source)) return null
        throw new Error(
          `client bundle purity: "${source}" is not a platform module — `
          + 'cross-plugin value imports are forbidden; collaborate through cordis services',
        )
      },
    }, {
      name: 'dsh-css-modules-inline',
      resolveId(source: string, importer: string | undefined) {
        if (!source.endsWith('.module.css')) return null
        const abs = importer !== undefined ? sourceAssetPath(source, importer) : source
        return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
      },
      async load(virtualId: string) {
        if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
        const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
        this.addWatchFile(fileId)
        const source = await readFile(fileId)
        const { css, classMap } = compileClientStyles(packageId, fileId, source)
        return [
          `const css = ${JSON.stringify(css)};`,
          `const tagId = ${JSON.stringify(`${packageId}/${basename(fileId)}`)};`,
          'if (typeof document !== \'undefined\') {',
          // Keyed on the file, not the content: a same-document module
          // re-execution (HMR reload after a rebuild) must REPLACE the sheet,
          // or the new hashed class names run against the stale old CSS.
          '  let tag = document.querySelector(\'style[data-plugin-css=\' + JSON.stringify(tagId) + \']\');',
          '  if (tag === null) {',
          '    tag = document.createElement(\'style\');',
          '  }',
          `  tag.dataset.plugin = ${JSON.stringify(packageId)};`,
          '  tag.dataset.pluginCss = tagId;',
          '  if (!tag.isConnected) document.head.appendChild(tag);',
          '  tag.textContent = css;',
          '}',
          `export default ${JSON.stringify(classMap)};`,
        ].join('\n')
      },
    }],
    outputOptions: {
      entryFileNames: 'client.js',
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(packageId)}, factory: (require) => {`,
      footer: 'return module.exports; } });',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  }
}

export default defineConfig([
  nodeLibrary,
  ...['smooth-stream', 'smooth-cursor', 'smooth-bubble'].map(component => ({
    ...nodeLibrary,
    name: component,
    entry: { index: `components/${component}/src/index.ts` },
    outDir: `components/${component}/lib`,
  })),
  clientBundle('dsh-smooth-output', 'components/smooth-stream', 'index.ts'),
  clientBundle('dsh-smooth-cursor', 'components/smooth-cursor', 'index.tsx'),
  clientBundle('dsh-smooth-bubble', 'components/smooth-bubble', 'index.tsx'),
])
