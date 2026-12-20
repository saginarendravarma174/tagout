import { createPublicClient, encodeFunctionData, formatEther, formatUnits, http, parseAbi, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Journal } from './journal.ts'
import type { Settings } from './settings.ts'
import { TOKENS } from './tokens.ts'

// The way out: send everything in the spending wallet back to the vault.
//
// This is the one place a transaction is signed, so it is kept narrow:
//  - it runs only from the owner's command line, with the passphrase, while
//    the signer is stopped. No caller on the socket can ask for it.
//  - the transaction is built here, never supplied. It is a plain token
//    transfer, and the receiver is always the vault from the sealed settings.
//  - the chain is the sealed one. An endpoint for another chain is refused.
//  - the network fee is capped, so a lying endpoint cannot burn the wallet's
//    gas money by quoting an absurd price.
//
// The wallet pays the network fee itself, so it needs a little ETH. The owner
// sends that from the vault. ETH left over after the sweep is not returned.

const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 value) returns (bool)',
])
const MAX_FEE_WEI = 500_000_000_000_000n // 0.0005 ETH; a transfer on Base costs far less
const MAX_GAS = 150_000n

export type Swept = { amount: bigint; symbol: string; decimals: number; transaction: Hex }

export async function sweep(options: { privateKey: Hex; settings: Settings; journal: Journal; now?: number }): Promise<Swept> {
  const { settings, journal } = options
  const token = TOKENS.find((t) => t.chainId === settings.chainId)
  if (!token) throw new Error(`chain ${settings.chainId} is not supported`)
  const account = privateKeyToAccount(options.privateKey)
  const client = createPublicClient({ transport: http(settings.rpcUrl, { timeout: 15_000, retryCount: 0 }) })

  if ((await client.getChainId()) !== settings.chainId) throw new Error('the chain endpoint is for another chain')

  const amount = await client.readContract({ address: token.address, abi: ERC20, functionName: 'balanceOf', args: [account.address] })
  if (amount === 0n) throw new Error(`the wallet holds no ${token.symbol}; nothing to sweep`)

  const data = encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [settings.vault, amount] })
  const estimate = await client.estimateGas({ account: account.address, to: token.address, data })
  const gas = (estimate * 12n) / 10n
  const block = await client.getBlock()
  const maxPriorityFeePerGas = 1_000_000n
  const maxFeePerGas = (block.baseFeePerGas ?? 0n) * 2n + maxPriorityFeePerGas
  const fee = gas * maxFeePerGas
  if (gas > MAX_GAS || fee > MAX_FEE_WEI) {
    throw new Error(`the network fee quoted (${formatEther(fee)} ETH) is far above normal; not sending`)
  }
  const eth = await client.getBalance({ address: account.address })
  if (eth < fee) {
    throw new Error(`the wallet needs about ${formatEther(fee)} ETH for the network fee and has ${formatEther(eth)}; send a little ETH from the vault`)
  }
  const nonce = await client.getTransactionCount({ address: account.address, blockTag: 'pending' })

  // Journal first, sign second, as everywhere else.
  const now = options.now ?? Math.floor(Date.now() / 1000)
  journal.append('swept', now, `sweep ${formatUnits(amount, token.decimals)} ${token.symbol} to the vault ${settings.vault}`, null)

  const signed = await account.signTransaction({
    type: 'eip1559',
    chainId: settings.chainId,
    to: token.address,
    data,
    value: 0n,
    nonce,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
  })
  const transaction = await client.sendRawTransaction({ serializedTransaction: signed })
  const receipt = await client.waitForTransactionReceipt({ hash: transaction, timeout: 60_000 })
  if (receipt.status !== 'success') throw new Error(`the sweep transaction ${transaction} failed on chain`)
  return { amount, symbol: token.symbol, decimals: token.decimals, transaction }
}
