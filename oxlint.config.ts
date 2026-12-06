import { defineConfig } from 'oxlint'
import base from '@cordisjs/oxlint-config'

export default defineConfig({
  ...base,
  ignorePatterns: [...(base.ignorePatterns ?? []), '**/dist/**'],
  overrides: [
    ...(base.overrides ?? []),
    {
      files: ['packages/cli/**'],
      rules: {
        'no-console': 'off',
      },
    },
  ],
})
