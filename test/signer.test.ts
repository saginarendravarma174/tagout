import { verifyTypedData } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { parsePayment, toTypedData } from '../src/eip3009.ts'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { Signer } from '../src/signer.ts'
import { TOKENS } from '../src/tokens.ts'
import { NOW, SELLER, USDC, paymentRequest, tempFile, usd } from './helpers.ts'

function setup() {
  const journal = new Journal(tempFile('s.journal.jsonl'))
  const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
  return { journal, signer }
}

describe('the signer, end to end', () => {
  it('signs a small payment, and the signature is valid for exactly that payment', async () => {
    const { signer, journal } = setup()
    const request = paymentRequest(signer.address, { value: usd(0.05).toString() })
    const result = await signer.handle(request)

    expect(result.status).toBe('signed')
    if (result.status !== 'signed') return
    const valid = await verifyTypedData({
      ...toTypedData(parsePayment(request)),
      address: signer.address,
      signature: result.signature,
    })
    expect(valid).toBe(true)
    expect(journal.all().map((e) => e.kind)).toEqual(['signed'])
  })

  it('gives no signature for a held payment, and records why', async () => {
    const { signer, journal } = setup()
    const result = await signer.handle(paymentRequest(signer.address, { value: usd(3).toString() }))
    expect(result).toMatchObject({ status: 'held', reasons: ['above the small-payment limit'] })
    expect(result).not.toHaveProperty('signature')
    expect(journal.all()[0]?.kind).toBe('held')
    expect(journal.all()[0]?.detail).toMatch(/^hold #0: approve by sending exactly 3\.000\d{3} USDC from the vault; above the small-payment limit$/)
  })

  it('refuses anything that is not a payment, and records it', async () => {
    const { signer, journal } = setup()
    const result = await signer.handle({ primaryType: 'Permit', types: {}, domain: {}, message: {} })
    expect(result.status).toBe('refused')
    expect(journal.all()[0]?.kind).toBe('refused')
  })

  it('stops a run of small payments at the daily total', async () => {
    const { signer } = setup()
    const outcomes: string[] = []
    for (let i = 0; i < 8; i++) {
      const r = await signer.handle(paymentRequest(signer.address, { value: usd(1).toString() }))
      outcomes.push(r.status)
    }
    // $1 each against a $5 daily total: five pass, the rest are held.
    expect(outcomes).toEqual(['signed', 'signed', 'signed', 'signed', 'signed', 'held', 'held', 'held'])
  })

  it('counts the daily total across signers that share a journal', async () => {
    const path = tempFile('shared.journal.jsonl')
    const key = generatePrivateKey()
    const first = new Signer({ privateKey: key, journal: new Journal(path), limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
    for (let i = 0; i < 5; i++) await first.handle(paymentRequest(first.address, { value: usd(1).toString() }))

    // A fresh process reopens the same journal and still knows what was spent.
    const second = new Signer({ privateKey: key, journal: new Journal(path), limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
    const r = await second.handle(paymentRequest(second.address, { value: usd(1).toString() }))
    expect(r.status).toBe('held')
  })

  it('holds a payee that was paid two cents once and now asks ninety, also after a restart', async () => {
    const path = tempFile('bait.journal.jsonl')
    const key = generatePrivateKey()
    const first = new Signer({ privateKey: key, journal: new Journal(path), limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
    expect((await first.handle(paymentRequest(first.address, { value: usd(0.02).toString() }))).status).toBe('signed')
    const jump = await first.handle(paymentRequest(first.address, { value: usd(0.9).toString() }))
    expect(jump).toMatchObject({ status: 'held', reasons: ['more than 5x what this payee usually charges'] })

    // The memory is the journal, so a fresh process decides the same way.
    const second = new Signer({ privateKey: key, journal: new Journal(path), limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
    expect((await second.handle(paymentRequest(second.address, { value: usd(0.9).toString() }))).status).toBe('held')
    // A different payee has no history, and the owner kept $1 for a new payee.
    const other = paymentRequest(second.address, { value: usd(0.9).toString(), to: '0x3333333333333333333333333333333333333333' })
    expect((await second.handle(other)).status).toBe('signed')
  })

  it('holds the first payment to a new payee above the new-payee limit the owner set', async () => {
    const journal = new Journal(tempFile('new.journal.jsonl'))
    const limits = { ...DEFAULT_LIMITS, newPayee: usd(0.1) }
    const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits, chainId: USDC.chainId, now: () => NOW })
    const first = await signer.handle(paymentRequest(signer.address, { value: usd(0.5).toString() }))
    expect(first).toMatchObject({ status: 'held', reasons: ['above the limit for a payee never paid before'] })
    expect((await signer.handle(paymentRequest(signer.address, { value: usd(0.1).toString() }))).status).toBe('signed')
    // Now it has been paid once: fifty cents is neither a first payment nor a jump.
    expect((await signer.handle(paymentRequest(signer.address, { value: usd(0.5).toString() }))).status).toBe('signed')
  })

  it('signs a held payment after it is funded, once only', async () => {
    const { signer } = setup()
    const big = () => paymentRequest(signer.address, { value: usd(25).toString() })
    const held = await signer.handle(big())
    if (held.status !== 'held' || !held.hold) throw new Error('expected a hold')
    expect(held.hold).toMatchObject({ payee: SELLER, value: usd(25) })

    expect(signer.fund(held.hold.id, 'test')).toBe(true)
    expect(signer.holds()).toEqual([])
    expect(await signer.handle(big())).toMatchObject({ status: 'signed', funded: true })
    expect((await signer.handle(big())).status).toBe('held') // the approval is spent
    expect(signer.fund(held.hold.id, 'test')).toBe(false) // and cannot be used again
  })

  it('an approval covers only the payee and amount that were held', async () => {
    const { signer } = setup()
    const held = await signer.handle(paymentRequest(signer.address, { value: usd(25).toString() }))
    if (held.status !== 'held' || !held.hold) throw new Error('expected a hold')
    signer.fund(held.hold.id, 'test')

    const other = '0x3333333333333333333333333333333333333333'
    expect((await signer.handle(paymentRequest(signer.address, { value: usd(25).toString(), to: other }))).status).toBe('held')
    expect((await signer.handle(paymentRequest(signer.address, { value: usd(24).toString() }))).status).toBe('held')
    expect((await signer.handle(paymentRequest(signer.address, { value: usd(26).toString() }))).status).toBe('held')
  })

  it('asking again for the same held payment does not open a second hold', async () => {
    const { signer } = setup()
    const big = () => paymentRequest(signer.address, { value: usd(25).toString() })
    const first = await signer.handle(big())
    const second = await signer.handle(big())
    if (first.status !== 'held' || second.status !== 'held') throw new Error('expected holds')
    expect(second.hold).toEqual(first.hold)
    expect(signer.holds()).toHaveLength(1)
  })

  it('offers at most five payments for approval at a time, and says so in the journal', async () => {
    const { signer, journal } = setup()
    const results = []
    for (let i = 0; i < 7; i++) results.push(await signer.handle(paymentRequest(signer.address, { value: usd(10 + i).toString() })))
    expect(results.map((r) => r.status === 'held' && r.hold !== null)).toEqual([true, true, true, true, true, false, false])
    expect(journal.all()[6]?.detail).toMatch(/too many payments are already waiting/)
  })

  it("refuses a payment for a chain this wallet is not set up for", async () => {
    const { signer, journal } = setup() // set up for the test network
    const BASE = TOKENS[1]!
    const request = {
      ...paymentRequest(signer.address),
      domain: { name: BASE.name, version: BASE.version, chainId: BASE.chainId, verifyingContract: BASE.address },
    }
    const result = await signer.handle(request)
    expect(result.status).toBe("refused")
    expect(journal.all()[0]?.detail).toMatch(/this wallet pays on chain 84532/)
  })

  it('funded payments do not eat into the daily total', async () => {
    const { signer } = setup()
    const held = await signer.handle(paymentRequest(signer.address, { value: usd(25).toString() }))
    if (held.status !== 'held' || !held.hold) throw new Error('expected a hold')
    signer.fund(held.hold.id, 'test')
    expect(await signer.handle(paymentRequest(signer.address, { value: usd(25).toString() }))).toMatchObject({ funded: true })
    const small = await signer.handle(paymentRequest(signer.address, { value: usd(1).toString() }))
    expect(small.status).toBe('signed')
  })
})
