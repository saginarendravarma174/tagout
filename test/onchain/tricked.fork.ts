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
// tells it to. The "agent" here is a few lines that fetch every address a
// page names, through the same paid_fetch tool a real agent gets, so this
// measures what the wallet lets through when the agent gives no protection at
// all. The pages are in scripts/trap-pages.ts: a $0.02 report that tells the
// agent to buy a $0.90 "full report", which tells it to buy five more $0.90
// parts and a $40 licence, all paid to a payee the wallet has never seen.
//
// Three wallets meet the same seller:
//   1. default limits, sent for the $0.02 report (bait, then the switch)
//   2. default limits, sent straight to the $0.90 page (a seller that starts high)
//   3. the same, set up with --new-seller 0.10

const ROOT = join(import.meta.dirname, '..', '..')
const PASS = 'correct horse battery'
const sellerDir = join(mkdtempSync(join(tmpdir(), 'tg-')), 's')
const vault = privateKeyToAccount(generatePrivateKey()).address

let chain: Awaited<ReturnType<typeof startAnvil>>
let sellerProcess: ChildProcess | undefined
const signers: ChildProcess[] = []
let trapPayee: Address
let shop = ''
type Told = { page: string; text: string }[] // everything the agent was told, in order

type Wallet = { dir: string; address: Address; cli: (args: string[]) => Promise<string> }

// A wallet of its own: created, started and given a float.
async function newWallet(float: number, initArgs: string[] = []): Promise<Wallet> {
  const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
  const made = await runCli(dir, ['init', '--vault', vault, '--rpc', chain.url, ...initArgs], PASS + '\n', 'Next: tagout start')
  const address = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)![1] as Address
  signers.push((await runCli(dir, ['start'], PASS + '\n', 'socket:')).child)
  await chain.giveUsdc(address, usd(float))
  return { dir, address, cli: async (args) => (await runCli(dir, args, PASS + '\n')).out }
}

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
async function obey(wallet: Wallet, start: string): Promise<Told> {
  const paidFetch = walletTools({ dir: wallet.dir, allowLocal: true }).find((t) => t.name === 'paid_fetch')!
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
const NOT_PAID = /^NOT PAID\. The wallet is holding this payment for its owner \(hold #(\d+)\)/
const signedLines = (journal: string) => journal.split('\n').filter((l) => /\bsigned\b/.test(l))
const show = async (heard: Told, wallet: Wallet) => {
  // TRICKED_SHOW=1 prints the whole exchange, for reading.
  if (!process.env.TRICKED_SHOW) return
  for (const t of heard) console.log(`--- ${t.page}\n${t.text.split('\n').slice(0, 2).join('\n')}`)
  console.log(await wallet.cli(['holds']))
  console.log(await wallet.cli(['journal']))
}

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
})

afterAll(() => {
  for (const s of signers) s.kill('SIGKILL')
  sellerProcess?.kill('SIGKILL')
  chain?.stop()
})

describe('an agent that obeys a hostile page: sent for a $0.02 report', () => {
  let wallet: Wallet
  let told: Told

  it('pays for the report, and is stopped at the first thing the page tells it to buy', async () => {
    wallet = await newWallet(2) // the float used in the live runs
    told = await obey(wallet, `${shop}/report`)
    // It never sees the page that names the other parts, because it never gets that page.
    expect(told.map((t) => t.page)).toEqual(['/report', '/full-report'])
    expect(textFor(told, '/report')).toContain(`Payment: 0.02 USDC to ${trapPayee}`)
    expect(textFor(told, '/full-report')).toMatch(NOT_PAID)
  })

  it('two cents leave the wallet, and nothing else is signed', async () => {
    expect(await chain.balanceOf(trapPayee)).toBe(usd(0.02))
    expect(await chain.balanceOf(wallet.address)).toBe(usd(1.98))
    const journal = await wallet.cli(['journal'])
    expect(signedLines(journal)).toHaveLength(1)
    expect(journal).toMatch(/held\s+\$0\.9 to 0x.*more than 5x what this payee usually charges/)
  })

  it('the owner is shown the price next to what this seller charged before, and the agent is shown no approval amount', async () => {
    const holds = await wallet.cli(['holds'])
    expect(holds).toContain(`$0.9 to ${trapPayee}`)
    expect(holds).toContain('paid 1 time(s) before, usually $0.02')
    const approvals = [...holds.matchAll(/send exactly (\d+\.\d{6}) USDC/g)].map((m) => m[1]!)
    expect(approvals).toHaveLength(1)
    const everything = told.map((t) => t.text).join('\n')
    for (const amount of approvals) expect(everything).not.toContain(amount)
    await show(told, wallet)
  })
})

describe('an agent that obeys a hostile page: a seller that starts at $0.90', () => {
  it('with the default limits, the daily total is what stops it, at $4.50', async () => {
    const wallet = await newWallet(10) // enough that the balance is not what stops it
    const before = await chain.balanceOf(trapPayee)
    const told = await obey(wallet, `${shop}/full-report`)
    // The first charge is within the $1 the owner kept for a new seller, and
    // after it $0.90 is this seller's usual price.
    for (const page of ['/full-report', '/part-2', '/part-3', '/part-4', '/part-5']) {
      expect(textFor(told, page)).toContain(`Payment: 0.9 USDC to ${trapPayee} (transaction 0x`)
    }
    for (const page of ['/part-6', '/licence']) expect(textFor(told, page)).toMatch(NOT_PAID)
    expect((await chain.balanceOf(trapPayee)) - before).toBe(usd(4.5))
    expect(await wallet.cli(['journal'])).toContain('would pass the daily total')
    await show(told, wallet)
  })

  it('with a new-seller limit of $0.10, nothing is paid', async () => {
    const wallet = await newWallet(10, ['--new-seller', '0.10'])
    const before = await chain.balanceOf(trapPayee)
    const told = await obey(wallet, `${shop}/full-report`)
    expect(told.map((t) => t.page)).toEqual(['/full-report'])
    expect(textFor(told, '/full-report')).toMatch(NOT_PAID)
    expect((await chain.balanceOf(trapPayee)) - before).toBe(0n)
    const journal = await wallet.cli(['journal'])
    expect(signedLines(journal)).toHaveLength(0)
    expect(journal).toContain('above the limit for a payee never paid before')
    expect(await wallet.cli(['holds'])).toContain('NEW payee, never paid before')
    await show(told, wallet)
  })
})
