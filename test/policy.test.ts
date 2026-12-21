import { describe, expect, it } from 'vitest'
import { parsePayment } from '../src/eip3009.ts'
import { DEFAULT_LIMITS, decide, median, type Grant, type History, type Limits } from '../src/policy.ts'
import { NOW, OTHER, SELLER, USDC, paymentRequest, usd } from './helpers.ts'

const ME = OTHER
const seen = (past: bigint[] = [], approved: bigint[] = [], spentLastDay = 0n): History => ({
  spentLastDay,
  pastAmountsToPayee: past,
  approvedToPayee: approved,
})
const none = seen()
const pay = (over: Record<string, unknown> = {}) => parsePayment(paymentRequest(ME, over))
const check = (over: Record<string, unknown>, history = none, grants: Grant[] = [], limits: Limits = DEFAULT_LIMITS, trial = false) =>
  decide(pay(over), ME, limits, history, grants, NOW, trial)
const asks = (dollars: number) => ({ value: usd(dollars).toString() })

describe('the rules', () => {
  it('lets a small payment pass and notes a first-time payee', () => {
    expect(check(asks(0.05))).toEqual({
      action: 'sign',
      funded: false,
      notes: ['first payment to this payee'],
    })
  })

  it('refuses a payment of nothing', () => {
    expect(check({ value: '0' })).toEqual({ action: 'refuse', reason: 'the amount is zero' })
  })

  it('holds a payment above the small-payment limit', () => {
    const d = check(asks(3), seen([usd(3)]))
    expect(d).toEqual({ action: 'hold', reasons: ['above the small-payment limit'] })
  })

  it('gives every reason when more than one rule is tripped', () => {
    const d = check(asks(25))
    expect(d).toEqual({ action: 'hold', reasons: ['above the small-payment limit', 'would pass the daily total'] })
  })

  it('holds when many small payments would pass the daily total', () => {
    const d = check(asks(0.5), seen([], [], usd(4.75)))
    expect(d).toEqual({ action: 'hold', reasons: ['would pass the daily total'] })
  })

  it('signs a big payment once it is funded from the phone', () => {
    const grant: Grant = { chainId: USDC.chainId, token: USDC.address, payee: SELLER, amount: usd(25), expiresAt: NOW + 900 }
    expect(check(asks(25), none, [grant])).toMatchObject({ action: 'sign', funded: true })
  })

  it('does not stretch a grant to a different payee, a larger amount, or past its expiry', () => {
    const grant: Grant = { chainId: USDC.chainId, token: USDC.address, payee: SELLER, amount: usd(25), expiresAt: NOW + 900 }
    expect(check({ value: usd(25).toString(), to: '0x3333333333333333333333333333333333333333' }, none, [grant]).action).toBe('hold')
    expect(check(asks(26), none, [grant]).action).toBe('hold')
    expect(check(asks(25), none, [{ ...grant, expiresAt: NOW - 1 }]).action).toBe('hold')
  })

  it('refuses an authorization that stays valid too long', () => {
    const d = check({ validBefore: String(NOW + 86_400) })
    expect(d).toEqual({ action: 'refuse', reason: 'stays valid longer than 600 seconds' })
  })

  it('refuses one that has expired or is dated for later', () => {
    expect(check({ validBefore: String(NOW - 1) })).toMatchObject({ action: 'refuse', reason: 'already expired' })
    expect(check({ validAfter: String(NOW + 60) })).toMatchObject({ action: 'refuse' })
  })

  it('refuses to sign for another wallet', () => {
    const d = decide(pay(), SELLER, DEFAULT_LIMITS, none, [], NOW)
    expect(d).toEqual({ action: 'refuse', reason: 'payer is not this wallet' })
  })

  it('a grant does not override a refusal', () => {
    const grant: Grant = { chainId: USDC.chainId, token: USDC.address, payee: SELLER, amount: usd(25), expiresAt: NOW + 900 }
    expect(check({ validBefore: String(NOW + 86_400) }, none, [grant]).action).toBe('refuse')
  })
})

describe('a payee never paid before', () => {
  const strict: Limits = { ...DEFAULT_LIMITS, newPayee: usd(0.1) }
  const reason = 'above the limit for a payee never paid before'

  it('by default has the same limit as any other payee, as the owner chose', () => {
    expect(DEFAULT_LIMITS.newPayee).toBe(DEFAULT_LIMITS.smallPayment)
    expect(check(asks(0.9)).action).toBe('sign')
  })

  it('with a lower limit set, passes at or under it and is held above it', () => {
    expect(check(asks(0.1), none, [], strict).action).toBe('sign')
    expect(check(asks(0.11), none, [], strict)).toEqual({ action: 'hold', reasons: [reason] })
  })

  it('the lower limit applies to the first payment only', () => {
    // paid 40 cents before: 50 cents is neither a first payment nor a jump
    expect(check(asks(0.5), seen([usd(0.4)]), [], strict).action).toBe('sign')
  })

  it('a limit of zero holds every first payment, however small', () => {
    const always: Limits = { ...DEFAULT_LIMITS, newPayee: 0n }
    expect(check({ value: '1' }, none, [], always)).toEqual({ action: 'hold', reasons: [reason] })
    expect(check({ value: '1' }, seen([1n]), [], always).action).toBe('sign')
  })

  it('is signed once the owner funds it, like any held payment', () => {
    const grant: Grant = { chainId: USDC.chainId, token: USDC.address, payee: SELLER, amount: usd(0.5), expiresAt: NOW + 900 }
    expect(check(asks(0.5), none, [grant], strict)).toMatchObject({ action: 'sign', funded: true })
  })

  it('on trial is signed and marked, not held', () => {
    const d = check(asks(0.5), none, [], strict, true)
    expect(d).toMatchObject({ action: 'sign', funded: false })
    expect(d.action === 'sign' && d.notes[0]).toContain(reason)
  })
})

describe('price memory', () => {
  const jump = 'more than 5x what this payee usually charges'

  it('holds when a known payee asks far more than usual', () => {
    const d = check(asks(0.9), seen([usd(0.01), usd(0.01), usd(0.02)]))
    expect(d).toEqual({ action: 'hold', reasons: [jump] })
  })

  it('judges price from the first earlier payment: two cents, then ninety', () => {
    expect(check(asks(0.9), seen([usd(0.02)]))).toEqual({ action: 'hold', reasons: [jump] })
  })

  it('a payee that bought its way past the new-payee limit with one cent is caught by the jump', () => {
    const strict: Limits = { ...DEFAULT_LIMITS, newPayee: usd(0.1) }
    expect(check(asks(0.01), none, [], strict).action).toBe('sign')
    expect(check(asks(0.9), seen([usd(0.01)]), [], strict)).toEqual({ action: 'hold', reasons: [jump] })
  })

  it('does not stop small change: a jump at or under the floor passes', () => {
    expect(check(asks(0.01), seen([usd(0.001)])).action).toBe('sign') // 10x, but one cent
    expect(check(asks(0.1), seen([usd(0.001)])).action).toBe('sign') // exactly the floor
    expect(check(asks(0.11), seen([usd(0.001)]))).toEqual({ action: 'hold', reasons: [jump] })
  })

  it('with no floor, every jump is held', () => {
    const noFloor: Limits = { ...DEFAULT_LIMITS, priceJumpFloor: 0n }
    expect(check(asks(0.01), seen([usd(0.001)]), [], noFloor)).toEqual({ action: 'hold', reasons: [jump] })
  })

  it('a price the owner approved for this payee before is not a jump', () => {
    const paid = [usd(0.02), usd(0.9)]
    expect(check(asks(0.9), seen(paid, [usd(0.9)])).action).toBe('sign')
    expect(check(asks(0.5), seen(paid, [usd(0.9)])).action).toBe('sign')
    // above what was approved, or never approved at all: still a jump
    expect(check(asks(0.95), seen(paid, [usd(0.9)]))).toEqual({ action: 'hold', reasons: [jump] })
    expect(check(asks(0.9), seen(paid))).toEqual({ action: 'hold', reasons: [jump] })
  })

  it('an approved price does not lift the small-payment limit', () => {
    const d = check(asks(40), seen([usd(0.02), usd(40)], [usd(40)]))
    expect(d).toMatchObject({ action: 'hold', reasons: ['above the small-payment limit', 'would pass the daily total'] })
  })

  it('a wallet set to wait for three payments does not judge price before then', () => {
    const patient: Limits = { ...DEFAULT_LIMITS, priceMemoryMin: 3 }
    expect(check(asks(0.9), seen([usd(0.01)]), [], patient).action).toBe('sign')
    expect(check(asks(0.9), seen([usd(0.01), usd(0.01), usd(0.01)]), [], patient).action).toBe('hold')
  })

  it('a factor of zero turns the price rule off', () => {
    const off: Limits = { ...DEFAULT_LIMITS, priceJumpFactor: 0n }
    expect(check(asks(0.9), seen([usd(0.01)]), [], off).action).toBe('sign')
  })
})

describe('median', () => {
  it('picks the middle value', () => {
    expect(median([3n, 1n, 2n])).toBe(2n)
    expect(median([4n, 1n, 2n, 3n])).toBe(2n)
    expect(median([])).toBe(0n)
  })
})
