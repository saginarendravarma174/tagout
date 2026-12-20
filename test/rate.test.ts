import { generatePrivateKey } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { Signer } from '../src/signer.ts'
import { NOW, USDC, paymentRequest, tempFile } from './helpers.ts'

// The pace limit: a program that sends requests as fast as it can must not be
// able to fill the journal, and so the disk.

function setup(rate?: { burst: number; perSecond: number }) {
  let now = NOW
  const journal = new Journal(tempFile('rate.journal.jsonl'))
  const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, rate, now: () => now })
  return { signer, journal, later: (seconds: number) => (now += seconds) }
}

describe('the pace limit on signing requests', () => {
  it('lets a burst through, then refuses without reading the request', async () => {
    const { signer, journal } = setup({ burst: 5, perSecond: 1 })
    for (let i = 0; i < 5; i++) expect((await signer.handle(paymentRequest(signer.address))).status).toBe('signed')

    const sixth = await signer.handle(paymentRequest(signer.address))
    expect(sixth).toEqual({ status: 'refused', reason: 'too many requests' })
    // Even a request that is not a payment gets the same answer: it was not read.
    expect(await signer.handle({ junk: true })).toEqual({ status: 'refused', reason: 'too many requests' })
    expect(journal.all().filter((e) => e.kind === 'signed')).toHaveLength(5)
  })

  it('writes one journal line for a flood, not one per request', async () => {
    const { signer, journal } = setup({ burst: 2, perSecond: 1 })
    for (let i = 0; i < 500; i++) await signer.handle({ junk: i })
    const lines = journal.all()
    expect(lines).toHaveLength(3) // the two that were read, and one line about the flood
    expect(lines[2]!.detail).toMatch(/arriving faster than 2 at once and 1 a second/)
  })

  it('notes a flood that goes on at most once a minute', async () => {
    const { signer, journal, later } = setup({ burst: 1, perSecond: 0 })
    await signer.handle({ junk: 0 })
    for (let minute = 0; minute < 3; minute++) {
      for (let i = 0; i < 50; i++) await signer.handle({ junk: i })
      later(60)
    }
    expect(journal.all().filter((e) => /arriving faster/.test(e.detail))).toHaveLength(3)
  })

  it('lets requests through again as time passes, up to the burst', async () => {
    const { signer, later } = setup({ burst: 3, perSecond: 1 })
    for (let i = 0; i < 3; i++) await signer.handle(paymentRequest(signer.address))
    expect((await signer.handle(paymentRequest(signer.address))).status).toBe('refused')

    later(2)
    expect((await signer.handle(paymentRequest(signer.address))).status).toBe('signed')
    expect((await signer.handle(paymentRequest(signer.address))).status).toBe('signed')
    expect((await signer.handle(paymentRequest(signer.address))).status).toBe('refused')

    later(3600) // a long quiet spell does not save up more than the burst
    const fresh = () => paymentRequest(signer.address, { validBefore: String(NOW + 3602 + 300) })
    for (let i = 0; i < 3; i++) expect((await signer.handle(fresh())).status).toBe('signed')
    expect(await signer.handle(fresh())).toEqual({ status: 'refused', reason: 'too many requests' })
  })

  it('is off when no limit is given', async () => {
    const { signer } = setup()
    for (let i = 0; i < 200; i++) expect((await signer.handle({ junk: i })).status).toBe('refused')
    expect((await signer.handle(paymentRequest(signer.address))).status).toBe('signed')
  })
})
