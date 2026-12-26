import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['stages/**/*.test.ts'],
    environment: 'node',
    globals: false,
  },
})
