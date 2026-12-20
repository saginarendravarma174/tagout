import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEther, parseUnits, type Address } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { usd } from '../helpers.ts'
import { USDC, startAnvil, usdcAbi } from './anvil.ts'
import { runCli } from './cli.ts'

// A rehearsal of TESTNET.md: the same commands and the same three scripts the
// owner will run on the live test network, here against a local copy of it.
// The vault is the stand-in script, not a phone. The faucets are this test
// writing balances: 20 USDC and 0.0001 ETH, the smallest claims the faucets
// give, so the ETH amounts in the checklist are shown to be enough.

const ROOT = join(import.meta.dirname, '..', '..')
const PASS = 'correct horse battery'
const walletDir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
const sellerDir = join(mkdtempSync(join(tmpdir(), 'tg-')), 's')
const vaultDir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'v')

let chain: Awaited<ReturnType<typeof startAnvil>>
let vault: Address
let signerProcess: ChildProcess
let sellerProcess: ChildProcess | undefined
let wallet: Address
let seller: Address
let shop = ''

const cli = (args: string[], waitFor?: string) => runCli(walletDir, args, PASS + '\n', waitFor)

// Run a script to its end, or until its output contains `waitFor`.
function script(name: string, args: string[], waitFor?: string): Promise<{ child: ChildProcess; out: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, 'scripts', name), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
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
const pay = (page: string) => script('testnet-pay.ts', [`${shop}${page}`, '--dir', walletDir])
const vaultScript = (args: string[] = [], rpc = chain.url) => script('testnet-vault.ts', [...args, '--dir', vaultDir, '--rpc', rpc])
const sendFromVault = async (amount: string, unit: 'usdc' | 'eth', to: Address) => {
  const sent = await vaultScript(['send', amount, unit, to])
  expect(sent.out).toContain(`sent ${amount} ${unit === 'usdc' ? 'USDC' : 'ETH'} to ${to}`)
}

beforeAll(async () => {
  chain = await startAnvil(8550)
})

afterAll(() => {
  signerProcess?.kill('SIGKILL')
  sellerProcess?.kill('SIGKILL')
  chain?.stop()
})

describe('the test-network run, rehearsed', () => {
  it('step 1: the vault makes its key and shows what the faucets gave it', async () => {
    const first = await vaultScript()
    expect(first.code).toBe(0)
    vault = /vault address\s+(0x[0-9a-fA-F]{40})/.exec(first.out)![1] as Address
    expect(first.out).toMatch(/test USDC\s+0\n/)
    expect(statSync(join(vaultDir, 'vault-test-only.key')).mode & 0o777).toBe(0o600)

    await chain.giveUsdc(vault, usd(20)) // "the Circle faucet"
    await chain.testClient.setBalance({ address: vault, value: parseEther('0.0001') }) // "one ETH faucet claim"
    const second = await vaultScript()
    expect(second.out).toContain(`vault address   ${vault}`) // the same key as before
    expect(second.out).toMatch(/test USDC\s+20\n/)
    expect(second.out).toMatch(/test ETH\s+0\.0001\n/)
  })

  it('the vault refuses any network but the test network, and refuses a malformed send', async () => {
    const refused = await vaultScript([], 'https://mainnet.base.org') // one read-only call
    expect(refused.code).toBe(1)
    expect(refused.out).toMatch(/not Base Sepolia/)
    for (const bad of [['send', '2', 'usdc', '0x1234'], ['send', '2.0000001', 'usdc', vault], ['send', '2', 'dai', vault], ['send', '-2', 'usdc', vault]]) {
      expect((await vaultScript(bad)).code).toBe(1)
    }
    expect(await chain.balanceOf(vault)).toBe(usd(20))
  })

  it('step 2: the seller makes its key, asks for test ETH, then starts', async () => {
    const args = ['--dir', sellerDir, '--rpc', chain.url, '--port', '0']
    const first = await script('testnet-seller.ts', args)
    expect(first.code).toBe(2)
    expect(first.out).toMatch(/needs a little test ETH/)
    seller = /seller address\s+(0x[0-9a-fA-F]{40})/.exec(first.out)![1] as Address
    expect(statSync(join(sellerDir, 'seller-test-only.key')).mode & 0o777).toBe(0o600)

    await sendFromVault('0.00002', 'eth', seller)
    const second = await script('testnet-seller.ts', args, 'listening')
    sellerProcess = second.child
    expect(second.out).toContain(`seller address  ${seller}`) // the same key as before
    shop = /cheap page\s+(http:\/\/127\.0\.0\.1:\d+)\/cheap/.exec(second.out)![1]!
  })

  it('the seller refuses any network but the test network', async () => {
    const refused = await script('testnet-seller.ts', ['--dir', sellerDir, '--rpc', 'https://mainnet.base.org']) // one read-only call
    expect(refused.code).toBe(1)
    expect(refused.out).toMatch(/not Base Sepolia/)
  })

  it('steps 3 to 5: create the wallet, start it, and see a top-up from the vault as its balance', async () => {
    const made = await cli(['init', '--vault', vault, '--rpc', chain.url], 'Next: tagout start')
    wallet = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)![1] as Address
    signerProcess = (await cli(['start'], 'socket:')).child
    await sendFromVault('2', 'usdc', wallet)
    await new Promise((r) => setTimeout(r, 5_500)) // the balance is re-read at most every 5 seconds
    expect((await cli(['status'])).out).toMatch(/balance\s+\$2 /)
  })

  it('step 6: a $0.02 page is paid without asking anyone', async () => {
    const result = await pay('/cheap')
    expect(result.out).toContain('HTTP 200')
    expect(result.out).toMatch(new RegExp(`Payment: 0\\.02 USDC to ${seller} \\(transaction 0x[0-9a-f]{64}\\)`))
    expect(await chain.balanceOf(seller)).toBe(usd(0.02))
  })

  it('steps 7 and 8: a $3 page is held, the vault approves with the exact amount, and it is paid once', async () => {
    const held = await pay('/big')
    expect(held.code).toBe(1)
    expect(held.out).toMatch(/^NOT PAID\. The wallet is holding this payment for its owner \(hold #\d+\)/)

    const shown = (await cli(['holds'])).out
    expect(shown).toContain(`$3 to ${seller}`)
    const amount = /send exactly (3\.000\d{3}) USDC/.exec(shown)![1]!
    await sendFromVault(amount, 'usdc', wallet)

    let paid = { out: '', code: 1 as number | null }
    for (let i = 0; i < 20 && paid.code !== 0; i++) {
      await new Promise((r) => setTimeout(r, 1_000))
      paid = await pay('/big')
    }
    expect(paid.out).toContain(`Payment: 3 USDC to ${seller}`)
    expect(await chain.balanceOf(seller)).toBe(usd(3.02))
    expect((await pay('/big')).out).toMatch(/^NOT PAID/) // one approval, one payment
  })

  it('steps 9 and 10: the journal tells the story, and sweep returns what is left to the vault', async () => {
    const journal = (await cli(['journal'])).out
    expect(journal).toMatch(/signed\s+\$0\.02 to/)
    expect(journal).toMatch(/granted.*hold #\d+ funded \(top-up 0x/)
    expect(journal).toMatch(/signed \(funded\)\s+\$3 to/)

    signerProcess.kill('SIGTERM')
    await new Promise((r) => signerProcess.once('close', r))
    await sendFromVault('0.00002', 'eth', wallet)
    const left = await chain.balanceOf(wallet)
    const before = await chain.balanceOf(vault)
    expect((await cli(['sweep'])).out).toContain(`to your vault ${vault}`)
    expect(await chain.balanceOf(wallet)).toBe(0n)
    expect(await chain.balanceOf(vault)).toBe(before + left)

    // Of the 20 test USDC, 3.02 went to the seller and the rest is back in the vault.
    expect(await chain.balanceOf(vault)).toBe(usd(20) - usd(3.02))
    expect((await vaultScript()).out).toMatch(/test USDC\s+16\.98\n/)
    expect(readFileSync(join(walletDir, 'payments.journal.jsonl'), 'utf8')).toContain('"swept"')
  })
})
