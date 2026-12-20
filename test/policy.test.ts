import { describe, expect, it } from 'vitest'
import { parsePayment } from '../src/eip3009.ts'
import { DEFAULT_LIMITS, decide, median, type Grant, type History } from '../src/policy.ts'
import { NOW, OTHER, SELLER, USDC, paymentRequest, usd } from './helpers.ts'

const ME = OTHER
const none: History = { spentLastDay: 0n, pastAmountsToPayee: [] }
const pay = (over: Record<string, unknown> = {}) => parsePayment(paymentRequest(ME, over))
const check = (over: Record<string, unknown>, history = none, grants: Grant[] = []) =>
  decide(pay(over), ME, DEFAULT_LIMITS, history, grants, NOW)

describe('the rules', () => {
  it('lets a small payment pass and notes a first-time payee', () => {
    expect(check({ value: usd(0.05).toString() })).toEqual({
      action: 'sign',
      funded: false,
      notes: ['first payment to this payee'],
    })
  })

  it('holds a payment above the small-payment limit', () => {
    const d = check({ value: usd(3).toString() })
    expect(d).toEqual({ action: 'hold', reasons: ['above the small-payment limit'] })
  })

  it('gives every reason when more than one rule is tripped', () => {
    const d = check({ value: usd(25).toString() })
    expect(d).toEqual({ action: 'hold', reasons: ['above the small-payment limit', 'would pass the daily total'] })
  })

  it('holds when many small payments would pass the daily total', () => {
    const d = check({ value: usd(0.5).toString() }, { spentLastDay: usd(4.75), pastAmountsToPayee: [] })
    expect(d).toEqual({ action: 'hold', reasons: ['would pass the daily total'] })
  })

  it('holds when a known payee asks far more than usual', () => {
    const usual = { spentLastDay: 0n, pastAmountsToPayee: [usd(0.01), usd(0.01), usd(0.02)] }
    const d = check({ value: usd(0.9).toString() }, usual)
    expect(d.action).toBe('hold')
    expect(d).toMatchObject({ reasons: ['more than 5x what this payee usually charges'] })
  })

  it('does not judge price until it has seen enough payments', () => {
    const thin = { spentLastDay: 0n, pastAmountsToPayee: [usd(0.01)] }
    expect(check({ value: usd(0.9).toString() }, thin).action).toBe('sign')
  })

  it('signs a big payment once it is funded from the phone', () => {
    const grant: Grant = { chainId: USDC.chainId, token: USDC.address, payee: SELLER, amount: usd(25), expiresAt: NOW + 900 }
    expect(check({ value: usd(25).toString() }, none, [grant])).toMatchObject({ action: 'sign', funded: true })
  })

  it('does not stretch a grant to a different payee, a larger amount, or past its expiry', () => {
    const grant: Grant = { chainId: USDC.chainId, token: USDC.address, payee: SELLER, amount: usd(25), expiresAt: NOW + 900 }
    expect(check({ value: usd(25).toString(), to: '0x3333333333333333333333333333333333333333' }, none, [grant]).action).toBe('hold')
    expect(check({ value: usd(26).toString() }, none, [grant]).action).toBe('hold')
    expect(check({ value: usd(25).toString() }, none, [{ ...grant, expiresAt: NOW - 1 }]).action).toBe('hold')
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

describe('median', () => {
  it('picks the middle value', () => {
    expect(median([3n, 1n, 2n])).toBe(2n)
    expect(median([4n, 1n, 2n, 3n])).toBe(2n)
    expect(median([])).toBe(0n)
  })
})
