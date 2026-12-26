import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['stages/**/starter/**/*.test.ts'],
    exclude: ['node_modules/**'],
    environment: 'node',
    globals: false,
  },
})
