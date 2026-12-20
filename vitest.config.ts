import { defineConfig } from 'vitest/config'

// `pnpm test`: fast tests, no network.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
})
