import type { Address } from 'viem'
import type { Payment } from './eip3009.ts'

// The rules, in the token's smallest unit (USDC has 6 decimals, so 1_000_000
// is one dollar). The $1 per-payment default was chosen by the owner; the
// other defaults are still placeholders.
export type Limits = {
  smallPayment: bigint // at or under this, a payment can pass on its own
  dailyTotal: bigint // most that can pass on its own in any 24 hours
  maxValiditySeconds: number // longest a signed authorization may stay redeemable
  priceJumpFactor: bigint // hold if a payee asks this many times its usual; 0 turns it off
  priceMemoryMin: number // past payments needed before "usual" means anything
}

export const DEFAULT_LIMITS: Limits = {
  smallPayment: 1_000_000n, // $1
  dailyTotal: 5_000_000n, // $5
  maxValiditySeconds: 600, // 10 minutes
  priceJumpFactor: 5n,
  priceMemoryMin: 3,
}

// What the journal remembers that the rules need.
export type History = {
  spentLastDay: bigint // payments that passed on their own in the last 24 hours
  pastAmountsToPayee: bigint[] // every earlier payment to this payee, in this token
}

// Permission for one bigger payment, created when the owner funds a hold from
// the phone wallet. It covers exactly the payee and amount the owner approved.
export type Grant = {
  chainId: number
  token: Address
  payee: Address
  amount: bigint
  expiresAt: number // seconds since epoch
}

export type Decision =
  | { action: 'sign'; funded: boolean; notes: string[] }
  | { action: 'hold'; reasons: string[] }
  | { action: 'refuse'; reason: string }

// Trial mode is for trying the wallet out before trusting its limits. While
// it is on, a payment the amount rules would hold is signed anyway and the
// journal says what would have happened. Two things stay as strict as ever:
// requests that are refused are still refused, and nothing above this ceiling
// is signed on trial. The ceiling equals the payment library's own default
// cap, so a wallet on trial is never looser than a bare key with that library.
export const TRIAL_CEILING = 1_000_000n // $1
export const TRIAL_SECONDS = 7 * 24 * 3600

export function median(xs: bigint[]): bigint {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return s[Math.floor((s.length - 1) / 2)] ?? 0n
}

// Decide what to do with one payment. A pure function: same inputs, same
// answer, no clock or disk access of its own.
//
//   refuse  the request is wrong in a way no approval should fix
//   hold    a real payment, but too big or too odd to pass on its own
//   sign    within the rules, or already funded from the phone
export function decide(
  p: Payment,
  self: Address,
  limits: Limits,
  history: History,
  grants: Grant[],
  now: number,
  trial = false,
): Decision {
  if (p.from !== self) return { action: 'refuse', reason: 'payer is not this wallet' }
  if (p.to === self) return { action: 'refuse', reason: 'payee is this wallet' }
  if (p.validBefore <= BigInt(now)) return { action: 'refuse', reason: 'already expired' }
  if (p.validAfter > BigInt(now)) return { action: 'refuse', reason: 'not valid until a later time' }
  if (p.validBefore - BigInt(now) > BigInt(limits.maxValiditySeconds)) {
    return { action: 'refuse', reason: `stays valid longer than ${limits.maxValiditySeconds} seconds` }
  }

  const granted = grants.some(
    (g) =>
      g.chainId === p.token.chainId &&
      g.token === p.token.address &&
      g.payee === p.to &&
      g.amount === p.value &&
      g.expiresAt > now,
  )
  if (granted) return { action: 'sign', funded: true, notes: ['funded from the phone wallet'] }

  const reasons: string[] = []
  if (p.value > limits.smallPayment) reasons.push('above the small-payment limit')
  if (history.spentLastDay + p.value > limits.dailyTotal) reasons.push('would pass the daily total')

  const past = history.pastAmountsToPayee
  if (limits.priceJumpFactor > 0n && past.length >= limits.priceMemoryMin) {
    const usual = median(past)
    if (p.value > usual * limits.priceJumpFactor) {
      reasons.push(`more than ${limits.priceJumpFactor}x what this payee usually charges`)
    }
  }

  if (reasons.length > 0) {
    if (trial && p.value <= TRIAL_CEILING) {
      return { action: 'sign', funded: false, notes: [`TRIAL MODE, not enforced: would have been held (${reasons.join('; ')})`] }
    }
    return { action: 'hold', reasons }
  }
  return { action: 'sign', funded: false, notes: past.length === 0 ? ['first payment to this payee'] : [] }
}
