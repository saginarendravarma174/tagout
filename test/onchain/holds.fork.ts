import type { ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { wrapFetchWithPayment, x402Client } from '@x402/fetch'
import { parseEther, parseUnits, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tagoutSigner } from '../../src/adapter.ts'
import { Journal } from '../../src/journal.ts'
import { usd } from '../helpers.ts'
import { startPaidApi } from '../mock-api.ts'
import { USDC, startAnvil, usdcAbi } from './anvil.ts'
import { runCli } from './cli.ts'

// Approval by funding, with the real pieces: the signer as its own program,
// the official x402 client, and a local copy of Base Sepolia standing in for
// the chain. The "phone wallet" is an account this test controls.

const PASS = 'correct horse battery'
const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
const journalPath = join(dir, 'payments.journal.jsonl')
const seller = privateKeyToAccount(generatePrivateKey()).address

let chain: Awaited<ReturnType<typeof startAnvil>>
let api: Awaited<ReturnType<typeof startPaidApi>>
let signerProcess: ChildProcess
let wallet: Address
let vault: Awaited<ReturnType<typeof chain.fundedWallet>>
let stranger: Awaited<ReturnType<typeof chain.fundedWallet>>
let payingFetch: typeof fetch
const price = usd(0.5) // above this wallet's $0.10 small-payment limit

const cli = (args: string[], waitFor?: string) => runCli(dir, args, PASS + '\n', waitFor)
const send = async (from: typeof vault, amount: bigint) => {
  const hash = await from.writeContract({ address: USDC.address, abi: usdcAbi, functionName: 'transfer', args: [wallet, amount] })
  await chain.publicClient.waitForTransactionReceipt({ hash })
}
const tryToPay = () => payingFetch(api.url).then((r) => String(r.status), (e: Error) => e.message)

// What the owner reads off `tagout holds`: the exact amount that approves.
async function approvalAmount(): Promise<bigint> {
  const shown = (await cli(['holds'])).out
  const amount = /send exactly (\d+\.\d+) USDC/.exec(shown)?.[1]
  if (!amount) throw new Error(`no approval amount in: ${shown}`)
  return parseUnits(amount, 6)
}

// The watcher looks every few seconds; give it time to see a block.
async function payWithin(seconds: number): Promise<string> {
  let last = ''
  for (let i = 0; i < seconds * 2; i++) {
    last = await tryToPay()
    if (last === '200') return last
    await new Promise((r) => setTimeout(r, 500))
  }
  return last
}

beforeAll(async () => {
  chain = await startAnvil(8548)
  vault = await chain.fundedWallet()
  stranger = await chain.fundedWallet()
  await chain.giveUsdc(vault.account.address, usd(100))
  await chain.giveUsdc(stranger.account.address, usd(100))

  const made = await cli(
    ['init', '--vault', vault.account.address, '--rpc', chain.url, '--small-payment', '0.10', '--daily-total', '0.20'],
    'Next: tagout start',
  )
  wallet = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)?.[1] as Address
  signerProcess = (await cli(['start'], 'socket:')).child
  await send(vault, usd(2)) // the float: an ordinary top-up, approving nothing

  api = await startPaidApi({ payTo: seller, price: () => price, asset: USDC, settle: chain.settle })
  const client = new x402Client().register('eip155:*', new ExactEvmScheme(await tagoutSigner({ dir })))
  payingFetch = wrapFetchWithPayment(fetch, client)
})

afterAll(async () => {
  signerProcess?.kill('SIGKILL')
  await api?.close()
  chain?.stop()
})

describe('approving a held payment from the vault', () => {
  it('holds a payment above the limit and shows the owner how to approve it', async () => {
    expect(await tryToPay()).toMatch(/holding this payment.*hold #\d+/)
    const shown = (await cli(['holds'])).out
    expect(shown).toContain(`$0.5 to ${seller}`)
    expect(shown).toContain('NEW payee, never paid before')
    expect(await approvalAmount()).toBeGreaterThan(price)
    expect((await cli(['status'])).out).toMatch(/balance\s+\$2 /)
  })

  it('is not approved by the right amount from the wrong address', async () => {
    await send(stranger, await approvalAmount())
    await new Promise((r) => setTimeout(r, 6_000)) // more than one look by the watcher
    expect(await tryToPay()).toMatch(/holding this payment/)
  })

  it('is not approved by the wrong amount from the vault', async () => {
    await send(vault, price) // the plain price, without the hold's extra fraction
    await new Promise((r) => setTimeout(r, 6_000))
    expect(await tryToPay()).toMatch(/holding this payment/)
    expect(await chain.balanceOf(seller)).toBe(0n)
  })

  it('is approved by exactly that amount from the vault, for one payment only', async () => {
    await send(vault, await approvalAmount())
    expect(await payWithin(15)).toBe('200')
    expect(await chain.balanceOf(seller)).toBe(price)

    // The approval is spent: the same request is held again, under a new number.
    expect(await tryToPay()).toMatch(/holding this payment/)
    expect(await chain.balanceOf(seller)).toBe(price)

    const kinds = new Journal(journalPath).all().map((e) => e.kind)
    expect(kinds.filter((k) => k === 'granted')).toHaveLength(1)
    expect(kinds.filter((k) => k === 'signed')).toHaveLength(1)
  })
})

describe('sweeping the wallet back to the vault', () => {
  it('refuses while the signer is running', async () => {
    await expect(cli(['sweep'])).rejects.toThrow(/already running.*stop it first/)
  })

  it('needs gas money, then sends everything to the vault and nowhere else', async () => {
    signerProcess.kill('SIGTERM')
    await new Promise((r) => signerProcess.once('close', r))

    await expect(cli(['sweep'])).rejects.toThrow(/needs about .* ETH for the network fee/)

    await chain.testClient.setBalance({ address: wallet, value: parseEther('0.0001') })
    const inWallet = await chain.balanceOf(wallet)
    const inVault = await chain.balanceOf(vault.account.address)
    expect(inWallet).toBeGreaterThan(0n)

    const swept = (await cli(['sweep'])).out
    expect(swept).toContain(`to your vault ${vault.account.address}`)
    expect(await chain.balanceOf(wallet)).toBe(0n)
    expect(await chain.balanceOf(vault.account.address)).toBe(inVault + inWallet)

    const last = new Journal(journalPath).all().at(-1)
    expect(last?.kind).toBe('swept')

    await expect(cli(['sweep'])).rejects.toThrow(/nothing to sweep/)
  })

  it('cannot be opened with the wrong passphrase', async () => {
    await expect(runCli(dir, ['sweep'], 'not the passphrase\n')).rejects.toThrow(/wrong passphrase/)
  })
})
