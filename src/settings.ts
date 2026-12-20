import { getAddress, isAddress, zeroAddress, type Address } from 'viem'
import type { Limits } from './policy.ts'
import { TOKENS } from './tokens.ts'

// The owner's choices. They are stored inside the encrypted keystore, next to
// the key. A program on the machine cannot raise a limit or swap the vault
// address by editing a file: any change needs the passphrase.
export type Settings = {
  chainId: number // the one chain this wallet pays on
  vault: Address // the owner's own wallet; only its top-ups approve a held payment
  rpcUrl: string // where the wallet reads the chain: its balance and top-ups from the vault
  trialUntil: number // trial mode ends at this time (seconds since epoch); 0 means off
  alertUrl: string // where to send a note when a payment is held; empty means nowhere
  limits: Limits
}

// Public endpoints. The test network's is the default at setup. On Base the
// owner must name an endpoint at setup (see `init` in cli.ts); the entry here
// is only what an old wallet file without one falls back to.
export const DEFAULT_RPC: Record<number, string> = {
  84532: 'https://sepolia.base.org',
  8453: 'https://mainnet.base.org',
}

// The endpoint is believed when it reports a top-up, so it must be reached
// over HTTPS. Plain HTTP is accepted only for a server on this machine.
// The same rule applies to the alert address.
function checkUrl(text: string, what: string): void {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new Error(`${what} is not a valid URL`)
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`${what} must use https (http is allowed only for this machine)`)
  }
  if (url.username || url.password) throw new Error(`${what} must not carry a user name or password`)
}

// Refuse settings that make no sense, at setup and again at every start.
export function checkSettings(s: Settings): void {
  if (!TOKENS.some((t) => t.chainId === s.chainId)) throw new Error(`chain ${s.chainId} is not supported`)
  if (!isAddress(s.vault) || getAddress(s.vault) === zeroAddress) throw new Error('vault address is not valid')
  checkUrl(s.rpcUrl, 'the chain endpoint')
  if (s.alertUrl !== '') checkUrl(s.alertUrl, 'the alert address')
  if (!Number.isInteger(s.trialUntil) || s.trialUntil < 0) throw new Error('the trial end time is not valid')
  const l = s.limits
  if (l.smallPayment < 0n || l.newPayee < 0n || l.dailyTotal < 0n || l.priceJumpFactor < 0n || l.priceJumpFloor < 0n) {
    throw new Error('limits cannot be negative')
  }
  if (l.smallPayment > l.dailyTotal) throw new Error('the small-payment limit cannot exceed the daily total')
  if (l.newPayee > l.smallPayment) throw new Error('the new-seller limit cannot exceed the small-payment limit')
  if (!Number.isInteger(l.maxValiditySeconds) || l.maxValiditySeconds < 1 || l.maxValiditySeconds > 3600) {
    throw new Error('the validity limit must be between 1 second and 1 hour')
  }
  if (!Number.isInteger(l.priceMemoryMin) || l.priceMemoryMin < 1) throw new Error('price memory needs at least 1 payment')
}

// Big integers cannot be written as JSON numbers, so they are stored as text.
export function toStored(s: Settings): Record<string, unknown> {
  return {
    chainId: s.chainId,
    vault: s.vault,
    rpcUrl: s.rpcUrl,
    trialUntil: s.trialUntil,
    alertUrl: s.alertUrl,
    limits: {
      smallPayment: s.limits.smallPayment.toString(),
      newPayee: s.limits.newPayee.toString(),
      dailyTotal: s.limits.dailyTotal.toString(),
      maxValiditySeconds: s.limits.maxValiditySeconds,
      priceJumpFactor: s.limits.priceJumpFactor.toString(),
      priceMemoryMin: s.limits.priceMemoryMin,
      priceJumpFloor: s.limits.priceJumpFloor.toString(),
    },
  }
}

export function fromStored(x: unknown): Settings {
  const o = x as {
    chainId: number
    vault: string
    rpcUrl?: string
    trialUntil?: number
    alertUrl?: string
    limits: Record<string, string | number>
  }
  const settings: Settings = {
    chainId: Number(o.chainId),
    vault: getAddress(String(o.vault)),
    // Wallets made before this setting existed use the public endpoint.
    rpcUrl: typeof o.rpcUrl === 'string' ? o.rpcUrl : (DEFAULT_RPC[Number(o.chainId)] ?? ''),
    trialUntil: typeof o.trialUntil === 'number' ? o.trialUntil : 0,
    alertUrl: typeof o.alertUrl === 'string' ? o.alertUrl : '',
    // A wallet made before the new-payee limit and the price floor existed
    // behaves exactly as it did: the same limit for a new payee as for any
    // other, no floor, and the memory setting it was made with. Its owner
    // changes that with `tagout limits`.
    limits: {
      smallPayment: BigInt(o.limits.smallPayment ?? -1),
      newPayee: BigInt(o.limits.newPayee ?? o.limits.smallPayment ?? -1),
      dailyTotal: BigInt(o.limits.dailyTotal ?? -1),
      maxValiditySeconds: Number(o.limits.maxValiditySeconds),
      priceJumpFactor: BigInt(o.limits.priceJumpFactor ?? -1),
      priceMemoryMin: Number(o.limits.priceMemoryMin),
      priceJumpFloor: BigInt(o.limits.priceJumpFloor ?? 0),
    },
  }
  checkSettings(settings)
  return settings
}
