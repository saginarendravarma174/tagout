import { randomInt } from 'node:crypto'
import { formatUnits, type Address } from 'viem'
import type { Payment } from './eip3009.ts'

// A hold is a payment the rules would not pass on their own, waiting for the
// owner to approve it by funding it from the vault.
//
// Each hold gets its own approval amount: the payment's value plus a random
// fraction of a cent (for example 150.000137). Only a top-up of exactly that
// amount approves it. This ties the owner's approval to the one payment they
// looked at. Another request made before or after cannot use it, because its
// approval amount is different. The extra fraction stays in the wallet.
//
// Holds live in memory only and are forgotten when the signer stops. The
// journal records them but is never read back as authority: a program that
// rewrites the journal cannot create an approval that way.

export type Hold = {
  id: number
  chainId: number
  token: Address
  payee: Address
  value: bigint // what the seller is asking
  approve: bigint // what the vault must send, exactly, to approve it
  createdAt: number // seconds since epoch
  expiresAt: number
}

// An amount written with every decimal place, so 3.000120 is never shown as
// 3.00012. The owner types this number into a phone wallet.
export function exactAmount(units: bigint, decimals: number): string {
  const [whole, fraction = ''] = formatUnits(units, decimals).split('.')
  return `${whole}.${fraction.padEnd(decimals, '0')}`
}

export const MAX_HOLDS = 5 // more than this waiting at once is noise, or an attack
export const HOLD_SECONDS = 3600

export class Holds {
  private list: Hold[] = []

  active(now: number): Hold[] {
    this.list = this.list.filter((h) => h.expiresAt > now)
    return [...this.list]
  }

  // Returns the hold for this payment, or null when too many are waiting.
  // Asking again for the same payee and amount returns the same hold, so a
  // retrying agent does not fill the list.
  open(p: Payment, now: number, id: number): Hold | null {
    const live = this.active(now)
    const same = live.find(
      (h) => h.chainId === p.token.chainId && h.token === p.token.address && h.payee === p.to && h.value === p.value,
    )
    if (same) return same
    if (live.length >= MAX_HOLDS) return null

    let approve: bigint
    do {
      approve = p.value + BigInt(randomInt(1, 1000)) // 1 to 999 millionths of a dollar
    } while (live.some((h) => h.approve === approve))

    const hold: Hold = {
      id,
      chainId: p.token.chainId,
      token: p.token.address,
      payee: p.to,
      value: p.value,
      approve,
      createdAt: now,
      expiresAt: now + HOLD_SECONDS,
    }
    this.list.push(hold)
    return hold
  }

  // Remove a hold and hand it back; undefined if it is gone or expired.
  take(id: number, now: number): Hold | undefined {
    const hold = this.active(now).find((h) => h.id === id)
    if (hold) this.list = this.list.filter((h) => h !== hold)
    return hold
  }
}
