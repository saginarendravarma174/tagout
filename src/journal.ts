import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import type { Address } from 'viem'
import type { Payment } from './eip3009.ts'
import type { History } from './policy.ts'

// The journal is the signer's memory: one line per request, appended and never
// edited. Each line carries the hash of the line before it, so removing or
// changing a line breaks every hash after it.
//
// Limit: a program running as the same user can rewrite the whole file with
// fresh hashes. Detecting that needs the latest hash stored somewhere else,
// which is not built yet.

export type Kind = 'signed' | 'held' | 'refused' | 'granted' | 'swept'

export type PaymentRecord = {
  chainId: number
  token: Address
  from: Address
  to: Address
  value: string
  validAfter: string
  validBefore: string
  nonce: string
}

export type Entry = {
  seq: number
  time: number // seconds since epoch
  kind: Kind
  funded: boolean // true when the phone wallet paid for it
  detail: string
  payment: PaymentRecord | null
  prev: string
  hash: string
}

const GENESIS = '0'.repeat(64)

export function recordOf(p: Payment): PaymentRecord {
  return {
    chainId: p.token.chainId,
    token: p.token.address,
    from: p.from,
    to: p.to,
    value: p.value.toString(),
    validAfter: p.validAfter.toString(),
    validBefore: p.validBefore.toString(),
    nonce: p.nonce,
  }
}

// The hash covers every field except the hash itself, in this fixed order.
function hashOf(e: Omit<Entry, 'hash'>): string {
  const body = [e.seq, e.time, e.kind, e.funded, e.detail, e.payment, e.prev]
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

export class Journal {
  private entries: Entry[] = []
  private readonly path: string

  // Opens the file and checks the whole chain. Throws if any line was altered.
  constructor(path: string) {
    this.path = path
    if (!existsSync(path)) return
    const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.length > 0)
    let prev = GENESIS
    lines.forEach((line, i) => {
      const e = JSON.parse(line) as Entry
      const { hash, ...rest } = e
      if (e.seq !== i || e.prev !== prev || hashOf(rest) !== hash) {
        throw new Error(`journal is broken at line ${i + 1}`)
      }
      prev = hash
      this.entries.push(e)
    })
  }

  all(): readonly Entry[] {
    return this.entries
  }

  append(kind: Kind, time: number, detail: string, payment: Payment | null, funded = false): Entry {
    const rest = {
      seq: this.entries.length,
      time,
      kind,
      funded,
      detail,
      payment: payment ? recordOf(payment) : null,
      prev: this.entries.at(-1)?.hash ?? GENESIS,
    }
    const entry: Entry = { ...rest, hash: hashOf(rest) }
    appendFileSync(this.path, JSON.stringify(entry) + '\n', { mode: 0o600 })
    this.entries.push(entry)
    return entry
  }

  // What passed on its own in the last 24 hours. Payments funded from the
  // phone are left out: the owner paid for those directly.
  spentLastDay(now: number): bigint {
    let total = 0n
    for (const e of this.entries) {
      if (e.kind === 'signed' && e.payment && !e.funded && e.time > now - 86_400) total += BigInt(e.payment.value)
    }
    return total
  }

  // What the rules need to know about the past, for one payee and token.
  history(p: Payment, now: number): History {
    const pastAmountsToPayee: bigint[] = []
    const approvedToPayee: bigint[] = []
    for (const e of this.entries) {
      if (e.kind !== 'signed' || !e.payment) continue
      const sameToken = e.payment.chainId === p.token.chainId && e.payment.token === p.token.address
      if (!sameToken || e.payment.to !== p.to) continue
      pastAmountsToPayee.push(BigInt(e.payment.value))
      if (e.funded) approvedToPayee.push(BigInt(e.payment.value))
    }
    return { spentLastDay: this.spentLastDay(now), pastAmountsToPayee, approvedToPayee }
  }
}
