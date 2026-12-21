import type { Address } from 'viem'
import type { Payment } from './eip3009.ts'

// The rules, in the token's smallest unit (USDC has 6 decimals, so 1_000_000
// is one dollar).
export type Limits = {
  smallPayment: bigint // at or under this, a payment can pass on its own
  newPayee: bigint // the same, for the first payment to a payee never paid before; 0 holds every first payment
  dailyTotal: bigint // most that can pass on its own in any 24 hours
  maxValiditySeconds: number // longest a signed authorization may stay redeemable
  priceJumpFactor: bigint // hold if a payee asks this many times its usual; 0 turns it off
  priceMemoryMin: number // past payments needed before "usual" means anything
  priceJumpFloor: bigint // a jump is held only when the new price is also above this
}

// The owner chose $1 per payment, and chose to keep the same $1 for a payee
// never paid before, so a lower new-payee limit is something an owner sets.
// Price is judged from the first earlier payment: a payee paid once at two
// cents that then asks ninety is held. The floor keeps that from stopping
// small change (a tenth of a cent becoming a cent); what can leak under the
// floor is bounded by the daily total.
export const DEFAULT_LIMITS: Limits = {
  smallPayment: 1_000_000n, // $1
  newPayee: 1_000_000n, // $1
  dailyTotal: 5_000_000n, // $5
  maxValiditySeconds: 600, // 10 minutes
  priceJumpFactor: 5n,
  priceMemoryMin: 1,
  priceJumpFloor: 100_000n, // $0.10
}

// What the journal remembers that the rules need.
export type History = {
  spentLastDay: bigint // payments that passed on their own in the last 24 hours
  pastAmountsToPayee: bigint[] // every earlier payment to this payee, in this token
  approvedToPayee: bigint[] // those of them the owner funded from the phone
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
  // A payment of nothing costs a seller nothing to ask for, and once signed it
  // would count as an earlier payment: the seller would stop being new, and
  // its next charge would skip the limit for a payee never paid before.
  if (p.value === 0n) return { action: 'refuse', reason: 'the amount is zero' }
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

  // A payee never paid before is where a tricked agent sends money, so it can
  // have a lower limit of its own. It is named as a reason only when it is
  // what stops the payment: above the small-payment limit, that rule says it.
  const past = history.pastAmountsToPayee
  if (past.length === 0 && p.value > limits.newPayee && p.value <= limits.smallPayment) {
    reasons.push('above the limit for a payee never paid before')
  }

  // A payee that asks far more than it usually does. A price the owner has
  // already approved for this payee is not a jump: without that, the payment
  // after an approved one would be held again for the same price.
  if (limits.priceJumpFactor > 0n && past.length >= limits.priceMemoryMin && past.length > 0) {
    const usual = median(past)
    const approvedBefore = history.approvedToPayee.some((a) => a >= p.value)
    if (p.value > usual * limits.priceJumpFactor && p.value > limits.priceJumpFloor && !approvedBefore) {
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
