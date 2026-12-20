import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Address, Hex } from 'viem'
import { TRANSFER_TYPES } from '../src/eip3009.ts'
import { TOKENS } from '../src/tokens.ts'

// The command-line tool the tests run. Normally the sources; `pnpm test:build`
// points this at the built files, to check what would be published.
export const CLI = process.env.TAGOUT_CLI ? resolve(process.env.TAGOUT_CLI) : join(import.meta.dirname, '..', 'src', 'cli.ts')

export const USDC = TOKENS[0]! // Base Sepolia
export const NOW = 1_800_000_000 // a fixed clock for tests
export const SELLER: Address = '0x1111111111111111111111111111111111111111'
export const OTHER: Address = '0x2222222222222222222222222222222222222222'
export const usd = (dollars: number) => BigInt(Math.round(dollars * 1_000_000))

let counter = 0
export function freshNonce(): Hex {
  counter += 1
  return `0x${counter.toString(16).padStart(64, '0')}`
}

// A request shaped the way an x402 client hands it to a wallet.
export function paymentRequest(from: Address, over: Record<string, unknown> = {}) {
  return {
    domain: { name: USDC.name, version: USDC.version, chainId: USDC.chainId, verifyingContract: USDC.address },
    types: TRANSFER_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from,
      to: SELLER,
      value: usd(0.01).toString(),
      validAfter: '0',
      validBefore: String(NOW + 300),
      nonce: freshNonce(),
      ...over,
    },
  }
}

export function tempFile(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'tagout-')), name)
}
