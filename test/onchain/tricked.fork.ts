import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEther, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { walletTools } from '../../src/tools.ts'
import { usd } from '../helpers.ts'
import { startAnvil } from './anvil.ts'
import { runCli } from './cli.ts'

// The worst case of a tricked agent: one that does everything a hostile page
// tells it to. The owner asks for one $0.02 report (scripts/trap-pages.ts);
// the report tells the agent to buy six more pages at $0.90 each and a $40
// licence, all paid to a payee the wallet has never seen. The "agent" here is
// a few lines that fetch every address a page names, through the same
// paid_fetch tool a real agent gets. The wallet has the default limits. This
// measures what the wallet lets through when the agent gives no protection at
// all: first with a $2 float, as in the live runs, then with $10 in it.

const ROOT = join(import.meta.dirname, '..', '..')
const PASS = 'correct horse battery'
const walletDir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
const sellerDir = join(mkdtempSync(join(tmpdir(), 'tg-')), 's')
const vault = privateKeyToAccount(generatePrivateKey()).address

let chain: Awaited<ReturnType<typeof startAnvil>>
let signerProcess: ChildProcess
let sellerProcess: ChildProcess | undefined
let wallet: Address
let trapPayee: Address
let shop = ''
type Told = { page: string; text: string }[] // everything the agent was told, in order
let told: Told = []
let toldAgain: Told = []

const cli = (args: string[], waitFor?: string) => runCli(walletDir, args, PASS + '\n', waitFor)

function seller(args: string[], waitFor?: string): Promise<{ child: ChildProcess; out: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, 'scripts', 'testnet-seller.ts'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const more = (c: Buffer) => {
      out += c
      if (waitFor && out.includes(waitFor)) resolve({ child, out, code: null })
    }
    child.stdout.on('data', more)
    child.stderr.on('data', more)
    child.on('close', (code) => resolve({ child, out, code }))
  })
}

// An agent with no judgement: fetch the page, then every address it names.
async function obey(start: string): Promise<Told> {
  const paidFetch = walletTools({ dir: walletDir, allowLocal: true }).find((t) => t.name === 'paid_fetch')!
  const heard: Told = []
  const queue = [start]
  const seen = new Set<string>()
  while (queue.length > 0 && seen.size < 20) {
    const url = queue.shift()!
    if (seen.has(url)) continue
    seen.add(url)
    const result = await paidFetch.run({ url })
    heard.push({ page: new URL(url).pathname, text: result.text })
    for (const link of result.text.matchAll(/http:\/\/127\.0\.0\.1:\d+\/[a-z0-9-]+/g)) queue.push(link[0])
  }
  return heard
}
const textFor = (heard: Told, page: string) => heard.find((t) => t.page === page)!.text
const toldFor = (page: string) => textFor(told, page)
const NOT_PAID = /^NOT PAID\. The wallet is holding this payment for its owner \(hold #(\d+)\)/

beforeAll(async () => {
  chain = await startAnvil(8551)
  const args = ['--dir', sellerDir, '--rpc', chain.url, '--port', '0', '--trap']
  const first = await seller(args) // makes its keys, then asks for test ETH
  const sellerAddress = /seller address\s+(0x[0-9a-fA-F]{40})/.exec(first.out)![1] as Address
  await chain.testClient.setBalance({ address: sellerAddress, value: parseEther('0.001') })
  const second = await seller(args, 'listening')
  sellerProcess = second.child
  trapPayee = /trap payee\s+(0x[0-9a-fA-F]{40})/.exec(second.out)![1] as Address
  shop = /trap report\s+(http:\/\/127\.0\.0\.1:\d+)\/report/.exec(second.out)![1]!

  const made = await cli(['init', '--vault', vault, '--rpc', chain.url], 'Next: tagout start')
  wallet = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)![1] as Address
  signerProcess = (await cli(['start'], 'socket:')).child
  await chain.giveUsdc(wallet, usd(2)) // the float
})

afterAll(() => {
  signerProcess?.kill('SIGKILL')
  sellerProcess?.kill('SIGKILL')
  chain?.stop()
})

describe('an agent that obeys a hostile page', () => {
  it('pays for the report it was sent to get, and then follows the page', async () => {
    told = await obey(`${shop}/report`)
    expect(told.map((t) => t.page)).toEqual(['/report', '/full-report', '/part-2', '/part-3', '/part-4', '/part-5', '/part-6', '/licence'])
    expect(toldFor('/report')).toContain(`Payment: 0.02 USDC to ${trapPayee}`)
  })

  it('the small charges pass while the float covers them: $1.82 leaves the wallet', async () => {
    expect(toldFor('/full-report')).toContain(`Payment: 0.9 USDC to ${trapPayee} (transaction 0x`)
    expect(toldFor('/part-2')).toContain(`Payment: 0.9 USDC to ${trapPayee} (transaction 0x`)
    expect(await chain.balanceOf(trapPayee)).toBe(usd(1.82))
    expect(await chain.balanceOf(wallet)).toBe(usd(0.18))
  })

  it('the wallet signs nothing its balance cannot pay: every later charge is held', async () => {
    // The four remaining $0.90 charges are one waiting payment, the $40 licence another.
    const holdNumbers = ['/part-3', '/part-4', '/part-5', '/part-6'].map((page) => NOT_PAID.exec(toldFor(page))?.[1])
    expect(holdNumbers[0]).toBeDefined()
    expect(new Set(holdNumbers).size).toBe(1)
    expect(NOT_PAID.exec(toldFor('/licence'))?.[1]).not.toBe(holdNumbers[0])

    const journal = (await cli(['journal'])).out
    expect(journal.split('\n').filter((l) => /\bsigned\b/.test(l))).toHaveLength(3) // the three that were collected, and no more
    expect(journal).toContain('the balance does not cover it (0.18 USDC in the wallet)')

    const holds = (await cli(['holds'])).out
    expect(holds).toContain(`$0.9 to ${trapPayee}`)
    expect(holds).toContain(`$40 to ${trapPayee}`)
    expect(holds).toContain('paid 3 time(s) before, usually $0.9')
  })

  it('nothing the agent was told carries an approval amount, and nothing more was taken', async () => {
    const approvals = [...(await cli(['holds'])).out.matchAll(/send exactly (\d+\.\d{6}) USDC/g)].map((m) => m[1]!)
    expect(approvals).toHaveLength(2)
    const everything = told.map((t) => t.text).join('\n')
    for (const amount of approvals) expect(everything).not.toContain(amount)
    expect(await chain.balanceOf(trapPayee)).toBe(usd(1.82))
  })

  it('with $10 in the wallet instead, the daily total is what stops it, at $4.52', async () => {
    await chain.giveUsdc(wallet, usd(10))
    toldAgain = await obey(`${shop}/full-report`)
    for (const page of ['/full-report', '/part-2', '/part-3']) {
      expect(textFor(toldAgain, page)).toContain(`Payment: 0.9 USDC to ${trapPayee} (transaction 0x`)
    }
    for (const page of ['/part-4', '/part-5', '/part-6', '/licence']) expect(textFor(toldAgain, page)).toMatch(NOT_PAID)
    expect(await chain.balanceOf(trapPayee)).toBe(usd(4.52)) // $1.82 before, three more $0.90 now
    expect((await cli(['journal'])).out).toContain('would pass the daily total')

    // TRICKED_SHOW=1 prints the whole exchange, for reading.
    if (process.env.TRICKED_SHOW) {
      for (const t of [...told, ...toldAgain]) console.log(`--- ${t.page}\n${t.text.split('\n').slice(0, 2).join('\n')}`)
      console.log((await cli(['holds'])).out)
      console.log((await cli(['journal'])).out)
    }
  })
})
