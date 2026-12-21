import { createServer } from 'node:http'
import { createConnection, type AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeAbiParameters, encodeEventTopics, numberToHex, parseAbiItem, type Address, type Hex } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { afterEach, describe, expect, it } from 'vitest'
import type { Funds } from '../src/funds.ts'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { startService } from '../src/service.ts'
import type { Settings } from '../src/settings.ts'
import { Signer } from '../src/signer.ts'
import { chainReader } from '../src/watcher.ts'
import { NOW, OTHER, SELLER, USDC, paymentRequest, tempFile, usd } from './helpers.ts'

// Each test here is something a hostile caller, seller or endpoint could do
// before the fix it names. They are kept together so the list can be read as
// what was tried.

const cleanups: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

describe('a payment of nothing', () => {
  it('is refused, so a free "first payment" cannot make a new seller look known', async () => {
    const journal = new Journal(tempFile('a.journal.jsonl'))
    const limits = { ...DEFAULT_LIMITS, newPayee: 0n } // the owner wants to see every new seller
    const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits, chainId: USDC.chainId, now: () => NOW })

    expect((await signer.handle(paymentRequest(signer.address, { value: '0' }))).status).toBe('refused')
    expect(journal.all().map((e) => e.kind)).toEqual(['refused'])

    // The seller is still new: its first real charge waits for the owner.
    const first = await signer.handle(paymentRequest(signer.address, { value: usd(0.05).toString() }))
    expect(first).toMatchObject({ status: 'held', reasons: ['above the limit for a payee never paid before'] })
  })
})

describe('text a caller chooses', () => {
  it('reaches the journal short and without control characters', async () => {
    const journal = new Journal(tempFile('a.journal.jsonl'))
    const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
    // Clear the screen, then draw a line that looks like a journal entry.
    const forged = `Permit\u001b[2J\u001b[H2027-01-01T00:00:00Z  signed  $0.01 to ${SELLER}\n` + 'A'.repeat(8000)

    await signer.handle({ primaryType: forged, types: {}, domain: {}, message: {} })
    await signer.handle({ ...paymentRequest(signer.address), types: { [forged]: [] } })

    for (const entry of journal.all()) {
      expect(entry.kind).toBe('refused')
      expect(entry.detail).not.toMatch(CONTROL)
      expect(entry.detail.length).toBeLessThan(200)
    }
    expect(journal.all()).toHaveLength(2)
  })
})

describe('money the owner sent to approve one payment', () => {
  it('is not spent by small payments before that payment is made', async () => {
    const chain = { balance: usd(2), collected: new Set<string>() }
    const journal = new Journal(tempFile('a.journal.jsonl'))
    const signer = new Signer({
      privateKey: generatePrivateKey(),
      journal,
      limits: DEFAULT_LIMITS,
      chainId: USDC.chainId,
      now: () => NOW,
      funds: async (nonces): Promise<Funds> => ({ balance: chain.balance, collected: nonces.map((n) => chain.collected.has(n)) }),
    })
    const pay = (dollars: number, to: Address = SELLER) =>
      signer.handle(paymentRequest(signer.address, { to, value: usd(dollars).toString() }))

    const held = await pay(3)
    if (held.status !== 'held' || !held.hold) throw new Error('expected a hold')
    chain.balance += held.hold.approve // the owner's top-up arrives
    expect(signer.fund(held.hold.id, 'test top-up')).toBe(true)

    // Before the agent retries, another seller charges as much as the rules allow.
    const small = []
    for (let i = 0; i < 5; i++) small.push((await pay(0.9, OTHER)).status)
    expect((await pay(3)).status).toBe('signed')

    // Everything signed must be payable from what the wallet holds.
    const promised = journal.all().filter((e) => e.kind === 'signed').reduce((sum, e) => sum + BigInt(e.payment!.value), 0n)
    expect(promised).toBeLessThanOrEqual(chain.balance)
    expect(small).toEqual(['signed', 'signed', 'held', 'held', 'held'])
  })
})

describe('a caller that sends its request a byte at a time', () => {
  it('is dropped after the time allowed for one request, not kept for as long as it keeps typing', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'run')
    const journal = new Journal(tempFile('a.journal.jsonl'))
    const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
    const service = await startService(dir, () => signer, { timeoutMs: 200 })
    cleanups.push(() => service.close())

    const started = Date.now()
    const lasted = await new Promise<number>((resolve) => {
      const s = createConnection(service.socketPath)
      const drip = setInterval(() => s.write('x'), 40) // never silent for 200 ms, never finished
      const done = () => (clearInterval(drip), resolve(Date.now() - started))
      s.on('error', done)
      s.on('close', done)
      setTimeout(() => (s.destroy(), done()), 3_000)
    })
    expect(lasted).toBeLessThan(1_500)
  })
})

describe('an endpoint that answers a search with transfers nobody asked for', () => {
  it('cannot make a transfer from another sender, to another wallet, of another token or withdrawn count as a top-up', async () => {
    const VAULT: Address = '0x3333333333333333333333333333333333333333'
    const WALLET: Address = '0x4444444444444444444444444444444444444444'
    const STRANGER: Address = '0x5555555555555555555555555555555555555555'
    const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
    const log = (token: Address, from: Address, to: Address, value: bigint, tx: number, removed = false) => ({
      address: token,
      topics: encodeEventTopics({ abi: [transfer], eventName: 'Transfer', args: { from, to } }),
      data: encodeAbiParameters([{ type: 'uint256' }], [value]),
      blockNumber: '0x10',
      blockHash: `0x${'11'.repeat(32)}`,
      transactionHash: numberToHex(tx, { size: 32 }),
      transactionIndex: '0x0',
      logIndex: numberToHex(tx),
      removed,
    })
    // The endpoint ignores the filter it was given and returns all of these.
    const logs = [
      log(USDC.address, VAULT, WALLET, 3_000_111n, 1), // the real top-up
      log(USDC.address, STRANGER, WALLET, 3_000_222n, 2), // not from the vault
      log(USDC.address, VAULT, STRANGER, 3_000_333n, 3), // not to this wallet
      log(STRANGER, VAULT, WALLET, 3_000_444n, 4), // another token
      log(USDC.address, VAULT, WALLET, 3_000_555n, 5, true), // withdrawn by the chain
    ]
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const { id } = JSON.parse(body) as { id: number }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: logs }))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    cleanups.push(() => void server.close())

    const settings: Settings = {
      chainId: USDC.chainId,
      vault: VAULT,
      rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      trialUntil: 0,
      alertUrl: '',
      limits: DEFAULT_LIMITS,
    }
    const found = await chainReader(settings, WALLET).topUps(1n, 32n)
    expect(found.map((t) => t.value)).toEqual([3_000_111n])
    expect(found[0]?.tx).toBe(numberToHex(1, { size: 32 }) satisfies Hex)
  })
})
