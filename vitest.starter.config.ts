import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['my-dsh/**/starter/**/*.test.ts'],
    exclude: ['node_modules/**', 'legacy/**'],
    environment: 'node',
    globals: false,
  },
})
