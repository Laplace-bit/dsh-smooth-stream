// Vitest harness for the follow-engine suite on checkouts without a sibling
// deepseek-harness tree: without the path-map plugin the `@deepseek-ai/*`
// specifiers fall through to prebuilt bundles that throw on .css imports, so
// inline them and let Vite transform the CSS modules. Test-only; never part of
// the published plugin. Run with:
//   pnpm exec vitest run --config vitest.local-stream.config.ts
import { defineConfig, mergeConfig } from 'vitest/config'
import base from './vitest.config.ts'

export default mergeConfig(
  base,
  defineConfig({
    test: {
      environment: 'jsdom',
      include: ['tests/stream.client.spec.tsx'],
      server: {
        deps: {
          // Inline every @deepseek-ai package so Vite transforms their
          // CSS-module imports instead of node-load failing on .css.
          inline: [/@deepseek-ai\//],
        },
      },
    },
  }),
)
