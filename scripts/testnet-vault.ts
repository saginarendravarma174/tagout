import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createPublicClient, createWalletClient, formatEther, formatUnits, getAddress, http, isAddress, parseAbi, parseEther, parseUnits, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { checkFolder } from '../src/service.ts'
import { TOKENS } from '../src/tokens.ts'

// A stand-in for the owner's phone wallet, for trying Tagout on the Base
// Sepolia TEST network without a phone.
//
// In real use the vault is a wallet on another device, and that separation is
// the whole point: nothing on the laptop can approve a payment. This script
// puts a "vault" key in a plain file on the laptop, so it proves the plumbing
// (the live network, the watcher, the exact-amount approval) and proves
// nothing about that separation. It is acceptable only because the key never
// holds anything but worthless test tokens. It refuses any other network.
//
//   node scripts/testnet-vault.ts                        address and balances (creates the key on first run)
//   node scripts/testnet-vault.ts send 2 usdc <address>
//   node scripts/testnet-vault.ts send 0.00002 eth <address>
//   --dir <folder>   where the vault's key lives (default ~/.tagout-testnet-vault)
//   --rpc <url>      the Base Sepolia endpoint (default https://sepolia.base.org)

const USDC = TOKENS.find((t) => t.chainId === 84532)!
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address to, uint256 amount) returns (bool)'])

function fail(message: string): never {
  console.error(`testnet-vault: ${message}`)
  process.exit(1)
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' }, rpc: { type: 'string' } } })
const dir = values.dir ?? join(homedir(), '.tagout-testnet-vault')
const rpc = values.rpc ?? 'https://sepolia.base.org'
const keyPath = join(dir, 'vault-test-only.key')

checkFolder(dir)
if (!existsSync(keyPath)) writeFileSync(keyPath, generatePrivateKey() + '\n', { mode: 0o600, flag: 'wx' })
const account = privateKeyToAccount(readFileSync(keyPath, 'utf8').trim() as Hex)

const reader = createPublicClient({ chain: baseSepolia, transport: http(rpc) })
if ((await reader.getChainId()) !== 84532) fail('that endpoint is not Base Sepolia. This script is for the test network only.')

async function show(): Promise<void> {
  const eth = await reader.getBalance({ address: account.address })
  const usdc = await reader.readContract({ address: USDC.address, abi: erc20, functionName: 'balanceOf', args: [account.address] })
  console.log('Test vault for Base Sepolia (test network only)')
  console.log(`vault address   ${account.address}`)
  console.log(`test USDC       ${formatUnits(usdc, USDC.decimals)}`)
  console.log(`test ETH        ${formatEther(eth)}`)
}

if (positionals.length === 0) {
  await show()
  process.exit(0)
}

const [command, amountText, unit, to] = positionals
if (command !== 'send' || positionals.length !== 4) fail('usage: testnet-vault.ts send <amount> usdc|eth <address>')
if (!to || !isAddress(to)) fail('the last word must be an address')
if (unit !== 'usdc' && unit !== 'eth') fail('the unit must be usdc or eth')
// The amount is sent exactly as typed. An approval depends on every decimal.
if (!amountText || !new RegExp(`^\\d+(\\.\\d{1,${unit === 'usdc' ? USDC.decimals : 18}})?$`).test(amountText)) fail(`"${amountText}" is not an amount`)

// Fees are set the way `tagout sweep` sets them, so a small faucet claim lasts.
const block = await reader.getBlock()
const maxPriorityFeePerGas = 1_000_000n
const fees = { maxPriorityFeePerGas, maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + maxPriorityFeePerGas }
const writer = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) })
const hash =
  unit === 'usdc'
    ? await writer.writeContract({ address: USDC.address, abi: erc20, functionName: 'transfer', args: [getAddress(to), parseUnits(amountText, USDC.decimals)], ...fees })
    : await writer.sendTransaction({ to: getAddress(to), value: parseEther(amountText), ...fees })
const receipt = await reader.waitForTransactionReceipt({ hash })
if (receipt.status !== 'success') fail(`the transaction failed on chain: ${hash}`)
console.log(`sent ${amountText} ${unit === 'usdc' ? 'USDC' : 'ETH'} to ${getAddress(to)} in block ${receipt.blockNumber}`)
console.log(`https://sepolia.basescan.org/tx/${hash}`)
