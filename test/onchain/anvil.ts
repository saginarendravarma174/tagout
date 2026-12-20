import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  numberToHex,
  parseAbi,
  parseEther,
  parseSignature,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { base, baseSepolia } from 'viem/chains'
import { TOKENS, type Token } from '../../src/tokens.ts'

// A local copy of Base Sepolia (an Anvil fork) for tests. Nothing here is sent
// to a real network: the fork reads public chain state once and then runs on
// this machine only.

export const USDC = TOKENS[0]! // Base Sepolia

// Which network is copied. Base Sepolia unless a test asks for Base itself.
// A copy of Base holds real contracts and real state, and still nothing done
// to it leaves this machine: no real payment is made.
export type Net = { token: Token; chain: typeof baseSepolia | typeof base; forkUrl: string }
export const SEPOLIA: Net = { token: TOKENS[0]!, chain: baseSepolia, forkUrl: 'https://sepolia.base.org' }
export const BASE: Net = { token: TOKENS[1]!, chain: base, forkUrl: process.env.BASE_FORK_URL ?? 'https://mainnet.base.org' }

export const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function transfer(address to, uint256 value) returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
])

export type Authorization = { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex }

export async function startAnvil(port: number, net: Net = SEPOLIA) {
  const USDC = net.token
  const chain = net.chain
  const url = `http://127.0.0.1:${port}`
  const local = join(homedir(), '.foundry', 'bin', 'anvil')
  const anvil = spawn(existsSync(local) ? local : 'anvil', ['--fork-url', net.forkUrl, '--port', String(port), '--silent'])

  const publicClient = createPublicClient({ chain, transport: http(url) })
  const testClient = createTestClient({ chain, mode: 'anvil', transport: http(url) })
  for (let i = 0; i < 100; i++) {
    try {
      await publicClient.getChainId()
      break
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  const balanceOf = (who: Address) =>
    publicClient.readContract({ address: USDC.address, abi: usdcAbi, functionName: 'balanceOf', args: [who] })

  // Give an address test USDC by writing its balance directly. Slot 9 is where
  // this USDC contract keeps balances; the result is checked with balanceOf,
  // so a wrong slot fails loudly.
  async function giveUsdc(who: Address, amount: bigint): Promise<void> {
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who, 9n]))
    await testClient.setStorageAt({ address: USDC.address, index: slot, value: numberToHex(amount, { size: 32 }) })
    if ((await balanceOf(who)) !== amount) throw new Error('could not set a test USDC balance')
  }

  // An account with gas money, for whoever submits transactions.
  async function fundedWallet() {
    const account = privateKeyToAccount(generatePrivateKey())
    await testClient.setBalance({ address: account.address, value: parseEther('1') })
    return createWalletClient({ account, chain, transport: http(url) })
  }

  // Submit a signed payment the way a facilitator would. The submitter only
  // pays gas; the contract checks the signature against every field.
  async function settle(a: Authorization, signature: Hex): Promise<Hex> {
    const relayer = await fundedWallet()
    const { r, s, yParity } = parseSignature(signature)
    const hash = await relayer.writeContract({
      address: USDC.address,
      abi: usdcAbi,
      functionName: 'transferWithAuthorization',
      args: [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, 27 + yParity, r, s],
    })
    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error('settlement reverted')
    return hash
  }

  return { url, publicClient, testClient, balanceOf, giveUsdc, fundedWallet, settle, stop: () => void anvil.kill() }
}
