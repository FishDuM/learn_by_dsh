import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['my-dsh/**/*.test.{ts,tsx}'],
    exclude: ['**/starter/**', 'node_modules/**', 'legacy/**'],
    environment: 'node',
    globals: false,
  },
})
