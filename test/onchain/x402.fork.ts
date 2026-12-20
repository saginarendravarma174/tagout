import type { ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { wrapFetchWithPayment, x402Client } from '@x402/fetch'
import type { Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tagoutSigner } from '../../src/adapter.ts'
import { Journal } from '../../src/journal.ts'
import { usd } from '../helpers.ts'
import { startPaidApi } from '../mock-api.ts'
import { USDC, startAnvil } from './anvil.ts'
import { runCli } from './cli.ts'

// The whole path, with the real pieces:
//
//   the official x402 client  ->  our adapter  ->  socket  ->  the signer,
//   running as its own program, started by the command-line tool
//
// paying a mock paid API that settles on a local copy of Base Sepolia.
// The wallet here allows $0.10 per payment and $0.20 per day on its own.

const PASS = 'correct horse battery'
const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
const journalPath = join(dir, 'payments.journal.jsonl')
const seller = privateKeyToAccount(generatePrivateKey()).address

let chain: Awaited<ReturnType<typeof startAnvil>>
let api: Awaited<ReturnType<typeof startPaidApi>>
let signerProcess: ChildProcess
let wallet: Address
let price = usd(0.01)
let payingFetch: typeof fetch

beforeAll(async () => {
  chain = await startAnvil(8547)

  const vault = privateKeyToAccount(generatePrivateKey()).address
  const cli = (args: string[], waitFor: string) => runCli(dir, args, PASS + '\n', waitFor)
  const made = await cli(['init', '--vault', vault, '--rpc', chain.url, '--small-payment', '0.10', '--daily-total', '0.20'], 'Next: tagout start')
  wallet = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)?.[1] as Address
  signerProcess = (await cli(['start'], 'socket:')).child
  await chain.giveUsdc(wallet, usd(10)) // the float

  api = await startPaidApi({ payTo: seller, price: () => price, asset: USDC, settle: chain.settle })

  // Exactly what a script does, with one line different: the signer.
  const signer = await tagoutSigner({ dir })
  const client = new x402Client().register('eip155:*', new ExactEvmScheme(signer))
  payingFetch = wrapFetchWithPayment(fetch, client)
})

afterAll(async () => {
  signerProcess?.kill('SIGKILL')
  await api?.close()
  chain?.stop()
})

const kinds = () => new Journal(journalPath).all().map((e) => e.kind)

describe('the real x402 client paying through the wallet', () => {
  it('pays a small price without anyone being asked', async () => {
    price = usd(0.01)
    const response = await payingFetch(api.url)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: 'the paid answer', paid: '10000' })
    expect(await chain.balanceOf(seller)).toBe(usd(0.01))
    expect(await chain.balanceOf(wallet)).toBe(usd(9.99))
    expect(kinds()).toEqual(['signed'])
  })

  it('does not pay when the seller asks for more than the small-payment limit', async () => {
    price = usd(0.5) // under the x402 client's own $1 cap, so only our wallet stands in the way
    await expect(payingFetch(api.url)).rejects.toThrow(/holding this payment/)
    expect(await chain.balanceOf(seller)).toBe(usd(0.01)) // nothing more moved
    expect(kinds()).toEqual(['signed', 'held'])
  })

  it('stops repeated small charges at the daily total', async () => {
    price = usd(0.05)
    const outcomes: string[] = []
    for (let i = 0; i < 6; i++) {
      outcomes.push(await payingFetch(api.url).then((r) => String(r.status), () => 'not paid'))
    }
    // $0.01 was spent earlier; the daily total is $0.20. Three more $0.05 payments fit, the rest do not.
    expect(outcomes).toEqual(['200', '200', '200', 'not paid', 'not paid', 'not paid'])
    expect(await chain.balanceOf(seller)).toBe(usd(0.16))
    expect(await chain.balanceOf(wallet)).toBe(usd(9.84))
  })

  it('the journal records every request and decision', () => {
    const entries = new Journal(journalPath).all() // opening it re-checks the hash chain
    expect(entries.filter((e) => e.kind === 'signed')).toHaveLength(4)
    expect(entries.filter((e) => e.kind === 'held')).toHaveLength(4)
    expect(entries.every((e) => e.payment?.to === seller)).toBe(true)
  })
})
