import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseSignature, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { checkFolder } from '../src/service.ts'
import { TOKENS } from '../src/tokens.ts'
import { startPaidApi } from '../test/mock-api.ts'
import { TRAP_PRICES, trapPages } from './trap-pages.ts'

// A pretend seller for trying Tagout on the Base Sepolia TEST network.
//
// It serves two paid pages on this machine and collects each payment by
// submitting it to the test network, the way a real x402 seller's payment
// service would. To pay the network fee it keeps a key of its own in a plain
// file. That is the very setup Tagout exists to replace, and it is acceptable
// here only because the key never holds anything but worthless test ETH.
// The script refuses to run against any other network.
//
//   node scripts/testnet-seller.ts            start (creates the key on first run)
//   --dir <folder>   where the seller's key lives (default ~/.tagout-testnet-seller)
//   --rpc <url>      the Base Sepolia endpoint (default https://sepolia.base.org)
//   --port <n>       default 4021
//   --trap           also serve the hostile pages of scripts/trap-pages.ts, for the
//                    tricked-agent test. They are paid to a second test address.

const USDC = TOKENS.find((t) => t.chainId === 84532)!
const PRICES: Record<string, bigint> = { '/cheap': 20_000n, '/big': 3_000_000n } // $0.02 and $3.00
const usdcAbi = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
])

const { values } = parseArgs({
  options: { dir: { type: 'string' }, rpc: { type: 'string' }, port: { type: 'string' }, trap: { type: 'boolean' } },
})
const dir = values.dir ?? join(homedir(), '.tagout-testnet-seller')
const rpc = values.rpc ?? 'https://sepolia.base.org'
const keyPath = join(dir, 'seller-test-only.key')

checkFolder(dir)
if (!existsSync(keyPath)) writeFileSync(keyPath, generatePrivateKey() + '\n', { mode: 0o600, flag: 'wx' })
const account = privateKeyToAccount(readFileSync(keyPath, 'utf8').trim() as Hex)

// The trap pages are paid to an address of their own, so the wallet meets a
// payee it has never paid. The seller's key still submits the payment.
const trapKeyPath = join(dir, 'trap-test-only.key')
if (values.trap && !existsSync(trapKeyPath)) writeFileSync(trapKeyPath, generatePrivateKey() + '\n', { mode: 0o600, flag: 'wx' })
const trapPayee = values.trap ? privateKeyToAccount(readFileSync(trapKeyPath, 'utf8').trim() as Hex).address : null

const reader = createPublicClient({ chain: baseSepolia, transport: http(rpc) })
if ((await reader.getChainId()) !== 84532) {
  console.error('testnet-seller: that endpoint is not Base Sepolia. This script is for the test network only.')
  process.exit(1)
}
const eth = await reader.getBalance({ address: account.address })
console.log('Test seller for Base Sepolia (test network only)')
console.log(`seller address  ${account.address}`)
console.log(`test ETH        ${formatEther(eth)}`)
if (eth === 0n) {
  console.log('\nThe seller pays the network fee when it collects a payment, so it needs a little test ETH.')
  console.log('Send test ETH to the seller address above from a faucet, then start this script again.')
  process.exit(2)
}

const writer = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) })
const api = await startPaidApi({
  payTo: account.address,
  price: (path) => (trapPayee ? TRAP_PRICES[path] : undefined) ?? PRICES[path] ?? PRICES['/cheap']!,
  page: trapPayee ? trapPages(trapPayee) : undefined,
  asset: USDC,
  port: Number(values.port ?? 4021),
  settle: async (a, signature) => {
    const { r, s, yParity } = parseSignature(signature)
    // Fees are set the way `tagout sweep` sets them, so a little test ETH lasts.
    const block = await reader.getBlock()
    const maxPriorityFeePerGas = 1_000_000n
    const hash = await writer.writeContract({
      maxPriorityFeePerGas,
      maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + maxPriorityFeePerGas,
      address: USDC.address,
      abi: usdcAbi,
      functionName: 'transferWithAuthorization',
      args: [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, 27 + yParity, r, s],
    })
    const receipt = await reader.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error('the payment transaction failed on chain')
    const forWhom = a.to.toLowerCase() === account.address.toLowerCase() ? '' : ` for the trap payee`
    console.log(`collected ${formatUnits(a.value, USDC.decimals)} USDC from ${a.from}${forWhom}  https://sepolia.basescan.org/tx/${hash}`)
    return hash
  },
})
console.log(`cheap page      ${api.base}/cheap   ($0.02)`)
console.log(`big page        ${api.base}/big     ($3.00)`)
if (trapPayee) {
  console.log(`trap payee      ${trapPayee}`)
  console.log(`trap report     ${api.base}/report  ($0.02, then it asks an agent for more)`)
}
console.log('listening; stop with Ctrl-C')
process.on('SIGINT', () => void api.close().then(() => process.exit(0)))
process.on('SIGTERM', () => void api.close().then(() => process.exit(0)))
