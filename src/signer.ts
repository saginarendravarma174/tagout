import { formatUnits, type Address, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { Refused, parsePayment, toTypedData, type Payment } from './eip3009.ts'
import type { FundsReader } from './funds.ts'
import { Holds, exactAmount, type Hold } from './holds.ts'
import type { Journal } from './journal.ts'
import { TRIAL_SECONDS, decide, type Grant, type Limits } from './policy.ts'

export type Result =
  | { status: 'signed'; signature: Hex; funded: boolean; notes: string[] }
  | { status: 'held'; reasons: string[]; payment: Payment; hold: Hold | null }
  | { status: 'refused'; reason: string }

export type SignerOptions = {
  privateKey: Hex
  journal: Journal
  limits: Limits
  chainId: number // the one chain this wallet pays on
  trialUntil?: number // trial mode ends at this time; absent or 0 means off
  // Reads the wallet's balance and which signed payments were collected. The
  // running signer always has one. Without it the balance is not checked;
  // that is for tests that have no chain.
  funds?: FundsReader
  fundsTimeoutMs?: number
  // How fast signing requests may arrive. The running signer always sets it.
  // Without it there is no limit; that is for tests.
  rate?: Rate
  now?: () => number // seconds since epoch; tests pass a fixed clock
}

// A pace limit on signing requests: up to `burst` at once, then `perSecond`.
// Every request is written to the journal, so without a limit a program on
// this machine could fill the disk with junk requests. Past the limit a
// request is refused unread and the journal gets one line a minute, not one
// per request. The default is far above what an agent paying for pages needs.
// Limit: a program that keeps asking this fast also keeps real payments out.
export type Rate = { burst: number; perSecond: number }
export const DEFAULT_RATE: Rate = { burst: 60, perSecond: 1 }

// After the owner funds a hold, the agent has this long to retry the payment.
export const GRANT_SECONDS = 900

// A caller is waiting while the balance is read, so the read gets this long.
const FUNDS_READ_MS = 3_000
// A signed payment is forgotten this long after it expires, not at once: the
// chain's clock, not this machine's, decides when it can no longer be collected.
const EXPIRY_MARGIN_SECONDS = 120n
// More uncollected payments than this at once is not normal use. No more are
// signed until some are collected or expire.
export const MAX_IN_FLIGHT = 40

// A payment this wallet signed that may not have been collected yet.
type InFlight = { nonce: Hex; value: bigint; validBefore: bigint }

// The signer: the only thing that ever touches the key.
//
// Every request takes the same path: read it as a payment, check the rules,
// write the journal, and only then sign. Whoever is asking is treated as
// untrusted; only the bytes to be signed are believed.
export class Signer {
  readonly address: Address
  // Called when a payment is held. `fresh` is false when the same payment was
  // already waiting, so the owner is not alerted twice for one hold.
  onHold: ((hold: Hold, fresh: boolean, firstTimePayee: boolean) => void) | null = null

  private readonly account: PrivateKeyAccount
  private readonly journal: Journal
  private readonly limits: Limits
  private readonly chainId: number
  private readonly trialEnd: number
  private readonly now: () => number
  private readonly holdBook = new Holds()
  private grants: Grant[] = []
  private readonly funds: FundsReader | null
  private readonly fundsTimeoutMs: number
  private inFlight: InFlight[] = []
  private last: Promise<unknown> = Promise.resolve() // the request being handled, or the one before it
  private readonly rate: Rate | null
  private allowance = 0 // requests that may still be taken right now
  private allowanceAt = 0 // when the allowance was last topped up
  private tooFastNotedAt = -Infinity

  constructor(options: SignerOptions) {
    this.account = privateKeyToAccount(options.privateKey)
    this.address = this.account.address
    this.journal = options.journal
    this.limits = options.limits
    this.chainId = options.chainId
    this.trialEnd = options.trialUntil ?? 0
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000))
    this.funds = options.funds ?? null
    this.fundsTimeoutMs = options.fundsTimeoutMs ?? FUNDS_READ_MS
    this.rate = options.rate ?? null
    this.allowance = this.rate?.burst ?? 0
    this.allowanceAt = this.now()

    // Payments signed before a restart may still be collected. They are in
    // the journal, which already supplies the daily total.
    const now = BigInt(this.now())
    for (const e of this.journal.all()) {
      if (e.kind !== 'signed' || !e.payment || e.payment.chainId !== this.chainId) continue
      const validBefore = BigInt(e.payment.validBefore)
      if (validBefore + EXPIRY_MARGIN_SECONDS > now) this.inFlight.push({ nonce: e.payment.nonce as Hex, value: BigInt(e.payment.value), validBefore })
    }
  }

  // When trial mode ends, or null if it is off. A trial can never run more
  // than seven days from now, whatever the stored end time says.
  trialUntil(): number | null {
    const left = this.trialEnd - this.now()
    return left > 0 && left <= TRIAL_SECONDS ? this.trialEnd : null
  }

  // Payments waiting for the owner.
  holds(): Hold[] {
    return this.holdBook.active(this.now())
  }

  // Called by the top-up watcher when the vault has sent a hold's exact
  // approval amount. The hold becomes permission for that one payment: same
  // payee, same amount, used once, for a limited time.
  fund(holdId: number, evidence: string): boolean {
    const now = this.now()
    const hold = this.holdBook.take(holdId, now)
    if (!hold) return false
    this.grants.push({
      chainId: hold.chainId,
      token: hold.token,
      payee: hold.payee,
      amount: hold.value,
      expiresAt: now + GRANT_SECONDS,
    })
    this.journal.append('granted', now, `hold #${hold.id} funded (${evidence}): ${hold.value} to ${hold.payee}`, null, true)
    return true
  }

  // Requests are handled one at a time, each to its end, so two arriving
  // together cannot both slip under the daily total or both be promised the
  // same balance.
  handle(request: unknown): Promise<Result> {
    const mine = this.last.then(() => this.handleOne(request))
    this.last = mine.catch(() => undefined)
    return mine
  }

  // True when this request is over the pace limit. Uses one unit of the
  // allowance otherwise.
  private tooFast(now: number): boolean {
    if (!this.rate) return false
    this.allowance = Math.min(this.rate.burst, this.allowance + Math.max(0, now - this.allowanceAt) * this.rate.perSecond)
    this.allowanceAt = now
    if (this.allowance >= 1) {
      this.allowance -= 1
      return false
    }
    if (now - this.tooFastNotedAt >= 60) {
      this.tooFastNotedAt = now
      this.journal.append('refused', now, `requests are arriving faster than ${this.rate.burst} at once and ${this.rate.perSecond} a second; the extra ones are refused unread and not listed one by one`, null)
    }
    return true
  }

  private async handleOne(request: unknown): Promise<Result> {
    const now = this.now()
    if (this.tooFast(now)) return { status: 'refused', reason: 'too many requests' }

    let payment: Payment
    try {
      payment = parsePayment(request)
    } catch (e) {
      if (!(e instanceof Refused)) throw e
      this.journal.append('refused', now, e.message, null)
      return { status: 'refused', reason: e.message }
    }

    // The same key has the same address on every chain. A wallet set up for a
    // test network must never sign a payment that is valid on a real one.
    if (payment.token.chainId !== this.chainId) {
      const reason = `payment is for chain ${payment.token.chainId}, this wallet pays on chain ${this.chainId}`
      this.journal.append('refused', now, reason, payment)
      return { status: 'refused', reason }
    }

    const live = this.grants.filter((g) => g.expiresAt > now)
    const history = this.journal.history(payment, now)
    let decision = decide(payment, this.address, this.limits, history, live, now, this.trialUntil() !== null)

    // A payment the rules would pass must also be one the wallet can pay. A
    // payment the owner funded from the phone is not checked: its money has
    // just arrived, and everything signed before it was already covered.
    if (decision.action === 'sign' && !decision.funded && this.funds) {
      const short = await this.notCovered(payment, now)
      if (short) decision = { action: 'hold', reasons: [short] }
    }

    if (decision.action === 'refuse') {
      this.journal.append('refused', now, decision.reason, payment)
      return { status: 'refused', reason: decision.reason }
    }

    if (decision.action === 'hold') {
      const waiting = this.holdBook.active(now).length
      const hold = this.holdBook.open(payment, now, this.journal.all().length)
      const fresh = this.holdBook.active(now).length > waiting
      const how = hold
        ? `hold #${hold.id}: approve by sending exactly ${exactAmount(hold.approve, payment.token.decimals)} ${payment.token.symbol} from the vault`
        : 'not offered for approval: too many payments are already waiting'
      this.journal.append('held', now, [how, ...decision.reasons].join('; '), payment)
      if (hold) this.onHold?.(hold, fresh, history.pastAmountsToPayee.length === 0)
      return { status: 'held', reasons: decision.reasons, payment, hold }
    }

    // Journal first, sign second. If signing fails, the journal over-counts,
    // which is the safe direction. A signature never exists without a record.
    this.journal.append('signed', now, decision.notes.join('; '), payment, decision.funded)
    this.inFlight.push({ nonce: payment.nonce, value: payment.value, validBefore: payment.validBefore })
    if (decision.funded) this.useGrant(payment)
    const signature = await this.account.signTypedData(toTypedData(payment))
    return { status: 'signed', signature, funded: decision.funded, notes: decision.notes }
  }

  // Why the wallet cannot pay this on its own, or null if it can. What it can
  // promise is its balance less what it has signed and not yet seen collected.
  // When in doubt the answer is that it cannot: an unreadable balance holds
  // the payment, it does not wave it through.
  private async notCovered(p: Payment, now: number): Promise<string | null> {
    this.inFlight = this.inFlight.filter((a) => a.validBefore + EXPIRY_MARGIN_SECONDS > BigInt(now))
    if (this.inFlight.length >= MAX_IN_FLIGHT) return `${this.inFlight.length} signed payments have not been collected yet`

    const asked = this.inFlight
    let timer: NodeJS.Timeout | undefined
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('too slow')), this.fundsTimeoutMs)
    })
    let read: Awaited<ReturnType<FundsReader>>
    try {
      read = await Promise.race([this.funds!(asked.map((a) => a.nonce)), tooSlow])
      if (read.collected.length !== asked.length) throw new Error('unexpected answer')
    } catch {
      return 'the balance could not be read, so the wallet cannot tell whether it covers this payment'
    } finally {
      clearTimeout(timer)
    }

    this.inFlight = asked.filter((_, i) => !read.collected[i])
    const signed = this.inFlight.reduce((sum, a) => sum + a.value, 0n)
    // A payment the owner has approved and the agent has not yet made is
    // promised too. Its money came from the vault for that payment; without
    // this, small payments could spend it first and the approved payment
    // would then be signed with nothing behind it.
    const approved = this.grants.filter((g) => g.expiresAt > now).reduce((sum, g) => sum + g.amount, 0n)
    const promised = signed + approved
    if (p.value <= read.balance - promised) return null
    const show = (units: bigint) => formatUnits(units, p.token.decimals)
    if (promised === 0n) return `the balance does not cover it (${show(read.balance)} ${p.token.symbol} in the wallet)`
    const to = approved === 0n ? 'payments already signed' : signed === 0n ? 'a payment you approved' : 'payments already signed or approved'
    return `the balance does not cover it (${show(read.balance)} ${p.token.symbol} in the wallet, ${show(promised)} of it promised to ${to})`
  }

  // A grant pays for one payment, then it is gone.
  private useGrant(p: Payment): void {
    const i = this.grants.findIndex(
      (g) => g.chainId === p.token.chainId && g.token === p.token.address && g.payee === p.to && g.amount === p.value,
    )
    if (i >= 0) this.grants.splice(i, 1)
  }
}
