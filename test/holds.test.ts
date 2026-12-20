import { generatePrivateKey } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { parsePayment } from '../src/eip3009.ts'
import { HOLD_SECONDS, Holds, exactAmount } from '../src/holds.ts'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { Signer } from '../src/signer.ts'
import { Watcher, type ChainReader } from '../src/watcher.ts'
import { NOW, USDC, paymentRequest, tempFile, usd } from './helpers.ts'

const ME = '0x00000000000000000000000000000000000000aa'
const pay = (dollars: number) => parsePayment(paymentRequest(ME, { value: usd(dollars).toString() }))

describe('holds', () => {
  it('gives each hold its own approval amount, a fraction of a cent above the price', () => {
    const holds = new Holds()
    const seen = new Set<bigint>()
    for (let i = 0; i < 5; i++) {
      const h = holds.open(pay(150), NOW + i * 4000, i)! // spaced out so each earlier one has expired
      expect(h.approve).toBeGreaterThan(usd(150))
      expect(h.approve).toBeLessThan(usd(150) + 1000n)
      seen.add(h.approve)
    }
    expect(seen.size).toBeGreaterThan(1) // random, not a fixed offset
  })

  it('never gives two waiting holds the same approval amount', () => {
    for (let round = 0; round < 200; round++) {
      const holds = new Holds()
      // Prices one millionth apart, so the approval amounts could collide.
      const amounts = [0, 1, 2, 3, 4].map((i) => holds.open(parsePayment(paymentRequest(ME, { value: (usd(5) + BigInt(i)).toString() })), NOW, i)!.approve)
      expect(new Set(amounts).size).toBe(5)
    }
  })

  it('writes the approval amount with every decimal place', () => {
    expect(exactAmount(3_000_120n, 6)).toBe('3.000120')
    expect(exactAmount(150_000_137n, 6)).toBe('150.000137')
    expect(exactAmount(5_000_000n, 6)).toBe('5.000000')
  })

  it('forgets a hold after an hour', () => {
    const holds = new Holds()
    const h = holds.open(pay(150), NOW, 1)!
    expect(holds.active(NOW + HOLD_SECONDS - 1)).toHaveLength(1)
    expect(holds.active(NOW + HOLD_SECONDS)).toHaveLength(0)
    expect(holds.take(h.id, NOW + HOLD_SECONDS)).toBeUndefined()
  })
})

// A pretend chain: the test decides the newest block and which top-ups from
// the vault exist. The real reader only ever returns transfers of the
// wallet's token from the vault to the wallet; that filter is tested against
// a real chain copy in test/onchain/holds.fork.ts.
function pretendChain(chainId = USDC.chainId) {
  const state = { head: 100n, transfers: [] as { value: bigint; block: bigint; tx: string }[], down: false, reads: 0, maxRange: 0n, widest: 0n }
  const reader: ChainReader = {
    chainId: async () => chainId,
    head: async () => {
      state.reads += 1
      if (state.down) throw new Error('connection refused')
      return state.head
    },
    topUps: async (from, to) => {
      const range = to - from + 1n
      if (state.maxRange > 0n && range > state.maxRange) throw new Error('RPC Request failed.\nStatus: 413')
      if (range > state.widest) state.widest = range
      return state.transfers.filter((t) => t.block >= from && t.block <= to)
    },
    balance: async () => 0n,
  }
  const topUp = (value: bigint) => {
    state.head += 1n
    state.transfers.push({ value, block: state.head, tx: `0xtx${state.head}` })
  }
  return { state, reader, topUp }
}

function setup(chainId?: number) {
  const journal = new Journal(tempFile('w.journal.jsonl'))
  const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
  const chain = pretendChain(chainId)
  const watcher = new Watcher({
    chainId: USDC.chainId,
    reader: chain.reader,
    holds: () => signer.holds(),
    fund: (id, evidence) => signer.fund(id, evidence),
    intervalMs: 3_600_000, // the tests call tick() themselves
  })
  const ask = (dollars: number) => signer.handle(paymentRequest(signer.address, { value: usd(dollars).toString() }))
  const hold = async (dollars: number) => {
    const r = await ask(dollars)
    if (r.status !== 'held' || !r.hold) throw new Error('expected a hold')
    return r.hold
  }
  return { journal, signer, watcher, ask, hold, ...chain }
}

describe('approving a held payment by funding it', () => {
  it('a top-up of exactly the approval amount lets that payment through, once', async () => {
    const t = setup()
    const h = await t.hold(25)
    await t.watcher.tick() // the watcher notices the hold

    t.topUp(h.approve)
    await t.watcher.tick()
    expect(t.signer.holds()).toEqual([])
    expect(await t.ask(25)).toMatchObject({ status: 'signed', funded: true })
    expect((await t.ask(25)).status).toBe('held')
    expect(t.journal.all().map((e) => e.kind)).toEqual(['held', 'granted', 'signed', 'held'])
    expect(t.journal.all()[1]?.detail).toMatch(/hold #0 funded \(top-up 0xtx101 in block 101\)/)
    t.watcher.stop()
  })

  it('any other amount approves nothing', async () => {
    const t = setup()
    const h = await t.hold(25)
    await t.watcher.tick()
    for (const wrong of [usd(25), h.approve - 1n, h.approve + 1n, usd(100)]) t.topUp(wrong)
    await t.watcher.tick()
    expect(t.signer.holds()).toHaveLength(1)
    expect((await t.ask(25)).status).toBe('held')
    t.watcher.stop()
  })

  it('a top-up the watcher had not yet read when the hold appeared cannot approve it', async () => {
    const t = setup()
    await t.hold(10) // keeps the watcher reading
    await t.watcher.tick()

    // A transfer of exactly the new hold's approval amount is already on
    // chain by the time the watcher first sees that hold. To the watcher this
    // is what a request shaped to match an earlier top-up looks like.
    const later = await t.hold(25)
    t.topUp(later.approve)
    await t.watcher.tick()
    await t.watcher.tick()
    expect(t.signer.holds().map((h) => h.id)).toContain(later.id)
    expect((await t.ask(25)).status).toBe('held')

    // The same amount sent after the watcher knows the hold does approve it.
    t.topUp(later.approve)
    await t.watcher.tick()
    expect((await t.ask(25)).status).toBe('signed')
    t.watcher.stop()
  })

  it('one top-up approves one hold, not a neighbour', async () => {
    const t = setup()
    const a = await t.hold(25)
    const b = await t.hold(30)
    await t.watcher.tick()
    t.topUp(b.approve)
    await t.watcher.tick()
    expect(t.signer.holds().map((h) => h.id)).toEqual([a.id])
    expect((await t.ask(25)).status).toBe('held')
    expect((await t.ask(30)).status).toBe('signed')
    t.watcher.stop()
  })

  it('an endpoint for another chain approves nothing, and says why', async () => {
    const t = setup(8453) // the endpoint answers for Base; the wallet is on Base Sepolia
    const h = await t.hold(25)
    await t.watcher.tick()
    t.topUp(h.approve)
    await t.watcher.tick()
    expect(t.signer.holds()).toHaveLength(1)
    expect(t.watcher.problem).toMatch(/another chain/)
    t.watcher.stop()
  })

  it('a failing endpoint approves nothing, and reading resumes when it is back', async () => {
    const t = setup()
    const h = await t.hold(25)
    await t.watcher.tick()
    t.state.down = true
    t.topUp(h.approve)
    await t.watcher.tick()
    expect(t.signer.holds()).toHaveLength(1)
    expect(t.watcher.problem).toMatch(/connection refused/)

    t.state.down = false
    await t.watcher.tick()
    expect(t.signer.holds()).toEqual([])
    expect(t.watcher.problem).toBeNull()
    t.watcher.stop()
  })

  it('reads in smaller pieces when the endpoint refuses a wide search, and misses nothing', async () => {
    const t = setup()
    t.state.maxRange = 60n // this endpoint searches at most 60 blocks at a time
    const h = await t.hold(25)
    await t.watcher.tick()

    // The chain runs far ahead (as after a pause), with the top-up in the middle.
    t.state.head += 700n
    t.topUp(h.approve)
    t.state.head += 900n
    for (let i = 0; i < 4 && t.signer.holds().length > 0; i++) await t.watcher.tick()
    expect(t.signer.holds()).toEqual([])
    expect(t.state.widest).toBeLessThanOrEqual(60n)
    expect((await t.ask(25)).status).toBe('signed')
    t.watcher.stop()
  })

  it('a price the owner approved for a payee is not held as a jump the next time', async () => {
    const t = setup()
    expect((await t.ask(0.02)).status).toBe('signed')
    const h = await t.hold(0.9) // 45 times the usual price
    await t.watcher.tick()
    t.topUp(h.approve)
    await t.watcher.tick()
    expect(await t.ask(0.9)).toMatchObject({ status: 'signed', funded: true })

    // A higher price than the one approved is still a jump; the approved
    // price itself now passes on its own.
    expect(await t.ask(0.95)).toMatchObject({ status: 'held', reasons: ['more than 5x what this payee usually charges'] })
    expect(await t.ask(0.9)).toMatchObject({ status: 'signed', funded: false })
    t.watcher.stop()
  })

  it('stops reading the chain when nothing is waiting', async () => {
    const t = setup()
    const h = await t.hold(25)
    await t.watcher.tick()
    t.topUp(h.approve)
    await t.watcher.tick() // funds the hold; nothing is left waiting
    const reads = t.state.reads
    t.watcher.wake() // would start a timer only if there were work; one look, then asleep again
    await new Promise((r) => setTimeout(r, 20))
    await t.watcher.tick()
    await t.watcher.tick()
    expect(t.state.reads - reads).toBeLessThanOrEqual(3)
    t.watcher.stop()
    await t.watcher.tick()
    expect(t.state.reads - reads).toBeLessThanOrEqual(3)
  })
})
