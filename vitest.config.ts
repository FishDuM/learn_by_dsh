import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['stages/**/*.test.ts'],
    exclude: ['**/starter/**', 'node_modules/**'],
    environment: 'node',
    globals: false,
  },
})
