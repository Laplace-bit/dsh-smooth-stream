import * as react from 'react'
import * as jsx from 'react/jsx-runtime'
import { loadClientBundle } from './client-bundle.ts'

export const { LocaleRuntime } = loadClientBundle<typeof import('@deepseek-ai/dsh-client-locale/client')>(
  '@deepseek-ai/dsh-client-locale',
  {
    react,
    'react/jsx-runtime': jsx,
    // Only the Host settings row uses these; LocaleRuntime runs standalone.
    '@deepseek-ai/dsh-client-ui-primitives': {},
    '@deepseek-ai/dsh-client-store': {},
  },
)
