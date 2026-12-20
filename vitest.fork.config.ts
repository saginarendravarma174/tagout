import { defineConfig } from 'vitest/config'

// `pnpm test:fork`: needs Anvil and network access. It copies Base Sepolia
// into a local chain and runs there; nothing is sent to a real network.
// The files run one at a time: each starts its own copy of the chain, and
// several at once ask more of the public endpoint than it will answer.
export default defineConfig({
  test: { include: ['test/onchain/*.fork.ts'], testTimeout: 60_000, hookTimeout: 90_000, fileParallelism: false },
})
