import { defineConfig } from 'vitest/config'

// `pnpm test`: fast tests, no network.
export default defineConfig({
  // Some tests start the command-line tool several times, and each start
  // stretches the passphrase on purpose. A slow machine needs more than the
  // default 5 seconds.
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000 },
})
