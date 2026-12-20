import { createPublicClient, http, parseAbi, type Address, type Hex } from 'viem'
import type { Settings } from './settings.ts'
import { TOKENS } from './tokens.ts'

// The chain read behind the balance check.
//
// Before the signer signs a payment on its own, it asks two things: how much
// of the token the wallet holds, and which of the payments it signed earlier
// have been collected. A signed payment that no one has collected yet is a
// promise: the seller can still take it until it expires. So what the wallet
// can safely promise next is its balance less those promises.
//
// Both answers must describe the same moment. If they came from two reads, a
// payment collected in between would be counted twice or not at all. They are
// therefore asked in one call, through Multicall3, a widely used contract
// that only bundles read calls. It has the same address on Base and on Base
// Sepolia; its code on the two was compared and found identical on 2026-12-19.
//
// What it trusts: the chain endpoint in the sealed settings, as the watcher
// does. An endpoint that overstates the balance turns this check off; it
// cannot make the wallet sign anything the other rules would not.
//
// What the endpoint learns that it did not before: when the wallet is about
// to pay, and the nonces of payments it has signed and not yet seen collected.

export type Funds = { balance: bigint; collected: boolean[] }
// `nonces` are the payments signed earlier; `collected` answers for each, in order.
export type FundsReader = (nonces: Hex[]) => Promise<Funds>

const TOKEN_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
])
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
const TIMEOUT_MS = 3_000 // a caller waits for this read, so it must be short

export function fundsReader(settings: Settings, wallet: Address): FundsReader {
  const token = TOKENS.find((t) => t.chainId === settings.chainId)
  if (!token) throw new Error(`chain ${settings.chainId} is not supported`)
  const client = createPublicClient({ transport: http(settings.rpcUrl, { timeout: TIMEOUT_MS, retryCount: 0 }) })
  let chainChecked = false

  return async (nonces) => {
    // A balance on another chain says nothing about this wallet's money.
    if (!chainChecked) {
      if ((await client.getChainId()) !== settings.chainId) throw new Error('the chain endpoint is for another chain')
      chainChecked = true
    }
    const answers = await client.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: false, // one failed read fails the whole call: no partial answers
      batchSize: 0, // never split into several calls; they would describe different moments
      contracts: [
        { address: token.address, abi: TOKEN_ABI, functionName: 'balanceOf', args: [wallet] },
        ...nonces.map((nonce) => ({ address: token.address, abi: TOKEN_ABI, functionName: 'authorizationState', args: [wallet, nonce] })),
      ],
    })
    const [balance, ...collected] = answers as unknown[]
    if (typeof balance !== 'bigint' || collected.length !== nonces.length || collected.some((c) => typeof c !== 'boolean')) {
      throw new Error('the chain endpoint gave an unexpected answer')
    }
    return { balance, collected: collected as boolean[] }
  }
}
