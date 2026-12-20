import { generatePrivateKey } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import type { Funds } from '../src/funds.ts'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { MAX_IN_FLIGHT, Signer } from '../src/signer.ts'
import { NOW, USDC, paymentRequest, tempFile, usd } from './helpers.ts'

// The balance check: a payment the rules would pass is signed only if the
// wallet can pay it, counting what it has already promised.
//
// The chain here is a few lines: a balance, and the set of payments a seller
// has collected. Collecting one lowers the balance, as on the real chain.

function setup(balance: number, over: { limits?: typeof DEFAULT_LIMITS; key?: `0x${string}`; path?: string } = {}) {
  const chain = { balance: usd(balance), collected: new Set<string>(), reads: 0, fail: false, delayMs: 0 }
  const clock = { now: NOW }
  const path = over.path ?? tempFile('f.journal.jsonl')
  const journal = new Journal(path)
  const signer = new Signer({
    privateKey: over.key ?? generatePrivateKey(),
    journal,
    limits: over.limits ?? DEFAULT_LIMITS,
    chainId: USDC.chainId,
    now: () => clock.now,
    fundsTimeoutMs: 100,
    funds: async (nonces): Promise<Funds> => {
      chain.reads += 1
      if (chain.delayMs > 0) await new Promise((r) => setTimeout(r, chain.delayMs))
      if (chain.fail) throw new Error('the endpoint is down')
      return { balance: chain.balance, collected: nonces.map((n) => chain.collected.has(n)) }
    },
  })
  const pay = (dollars: number, more: Record<string, unknown> = {}) => {
    const request = paymentRequest(signer.address, { value: usd(dollars).toString(), validBefore: String(clock.now + 300), ...more })
    return { nonce: request.message.nonce, result: signer.handle(request) }
  }
  // The seller collects a payment: the money leaves and the chain remembers the nonce.
  const collect = (nonce: string, dollars: number) => {
    chain.collected.add(nonce)
    chain.balance -= usd(dollars)
  }
  return { chain, clock, journal, signer, pay, collect, path }
}
const lastDetail = (journal: Journal) => journal.all().at(-1)!.detail

describe('the balance check', () => {
  it('signs a payment the balance covers, and holds one it does not', async () => {
    const t = setup(0.5)
    expect((await t.pay(0.4).result).status).toBe('signed')

    const t2 = setup(0.5)
    const short = await t2.pay(0.6).result
    expect(short).toMatchObject({ status: 'held', reasons: ['the balance does not cover it (0.5 USDC in the wallet)'] })
    expect(short).not.toHaveProperty('signature')
    expect(t2.journal.all().map((e) => e.kind)).toEqual(['held'])
  })

  it('counts what it has signed and nobody has collected yet', async () => {
    const t = setup(2)
    expect((await t.pay(0.9).result).status).toBe('signed')
    expect((await t.pay(0.9).result).status).toBe('signed')
    // The balance still reads $2, but $1.80 of it is promised.
    const third = await t.pay(0.9).result
    expect(third.status).toBe('held')
    expect(lastDetail(t.journal)).toContain('the balance does not cover it (2 USDC in the wallet, 1.8 of it promised to payments already signed)')
    expect((await t.pay(0.2).result).status).toBe('signed') // the last 20 cents are free to promise
  })

  it('stops counting a payment once the seller has collected it', async () => {
    const t = setup(2)
    const first = t.pay(0.9)
    await first.result
    await t.pay(0.9).result
    expect((await t.pay(0.15).result).status).toBe('signed')
    expect((await t.pay(0.15).result).status).toBe('held') // 1.95 promised of 2

    t.collect(first.nonce, 0.9) // balance 1.10, promised 1.05
    expect((await t.pay(0.05).result).status).toBe('signed')
    expect((await t.pay(0.05).result).status).toBe('held')
  })

  it('stops counting a payment a while after it has expired, not at the moment it expires', async () => {
    const t = setup(1)
    await t.pay(0.9).result // valid for 300 seconds
    t.clock.now += 301
    expect((await t.pay(0.9).result).status).toBe('held') // this machine's clock may run ahead of the chain's
    t.clock.now += 120
    expect((await t.pay(0.9).result).status).toBe('signed')
  })

  it('holds the payment when the balance cannot be read, or the answer is too slow', async () => {
    const t = setup(5)
    t.chain.fail = true
    expect(await t.pay(0.02).result).toMatchObject({ status: 'held' })
    expect(lastDetail(t.journal)).toContain('the balance could not be read')

    t.chain.fail = false
    t.chain.delayMs = 300 // the test signer waits 100 ms
    expect((await t.pay(0.02).result).status).toBe('held')
    expect(t.journal.all().some((e) => e.kind === 'signed')).toBe(false)
  })

  it('does not let two requests arriving together be promised the same money', async () => {
    const t = setup(1)
    t.chain.delayMs = 20
    const both = await Promise.all([t.pay(0.9).result, t.pay(0.9).result])
    expect(both.map((r) => r.status).sort()).toEqual(['held', 'signed'])
  })

  it('does not ask the chain about requests it would not sign anyway', async () => {
    const t = setup(5)
    await t.pay(3).result // above the small-payment limit
    await t.signer.handle({ primaryType: 'Permit', types: {}, domain: {}, message: {} })
    expect(t.chain.reads).toBe(0)
  })

  it('signs a payment the owner funded without reading the balance, and counts it afterwards', async () => {
    const t = setup(1)
    const held = await t.pay(3).result
    if (held.status !== 'held' || !held.hold) throw new Error('expected a hold')
    t.chain.balance += held.hold.approve // the vault's top-up arrives
    expect(t.signer.fund(held.hold.id, 'top-up in a test')).toBe(true)

    t.chain.fail = true // even with the endpoint down, the funded payment goes through
    expect(await t.pay(3).result).toMatchObject({ status: 'signed', funded: true })
    t.chain.fail = false

    // Balance is about 4.0005 with 3 promised: one more dollar fits, a second does not.
    expect((await t.pay(1).result).status).toBe('signed')
    expect((await t.pay(1).result).status).toBe('held')
  })

  it('still counts payments signed before a restart', async () => {
    const key = generatePrivateKey()
    const first = setup(1, { key })
    expect((await first.pay(0.9).result).status).toBe('signed')

    const second = setup(1, { key, path: first.path }) // the same journal, a new signer
    expect((await second.pay(0.9).result).status).toBe('held')
    expect((await second.pay(0.1).result).status).toBe('signed')
  })

  it('signs no more when too many payments are waiting to be collected', async () => {
    const roomy = { ...DEFAULT_LIMITS, dailyTotal: usd(1000) }
    const t = setup(1000, { limits: roomy })
    for (let i = 0; i < MAX_IN_FLIGHT; i++) expect((await t.pay(0.01).result).status).toBe('signed')
    expect((await t.pay(0.01).result).status).toBe('held')
    expect(lastDetail(t.journal)).toContain(`${MAX_IN_FLIGHT} signed payments have not been collected yet`)
  })
})
