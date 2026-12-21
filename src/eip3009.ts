import { getAddress, isAddress, isHex, size, zeroAddress, type Address, type Hex } from 'viem'
import { plain } from './text.ts'
import { findToken, type Token } from './tokens.ts'

// The one message shape the signer will sign: an EIP-3009 transfer
// authorization. This is what the x402 `exact` scheme asks a wallet for.
// The list and its order are part of what gets hashed, so they are fixed here
// and a request must match them exactly.
export const TRANSFER_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const

// A payment, reduced to the facts the policy needs. Everything here comes from
// the bytes that will be signed, never from what the caller says about them.
export type Payment = {
  token: Token
  from: Address
  to: Address
  value: bigint
  validAfter: bigint // seconds since epoch
  validBefore: bigint // seconds since epoch
  nonce: Hex
}

// Thrown when a request is not a payment the signer understands.
export class Refused extends Error {}

function refuse(reason: string): never {
  throw new Refused(reason)
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function toUint(x: unknown, field: string): bigint {
  if (typeof x === 'bigint' && x >= 0n) return x
  if (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0) return BigInt(x)
  if (typeof x === 'string' && (/^\d+$/.test(x) || /^0x[0-9a-fA-F]+$/.test(x))) return BigInt(x)
  return refuse(`${field} is not a whole number`)
}

function toAddress(x: unknown, field: string): Address {
  if (typeof x !== 'string' || !isAddress(x, { strict: false })) return refuse(`${field} is not an address`)
  return getAddress(x)
}

// Turn a typed-data signing request into a Payment, or refuse it.
export function parsePayment(request: unknown): Payment {
  if (!isObject(request)) refuse('request is not an object')
  const { domain, types, primaryType, message } = request

  // The reason goes to the journal, which the owner reads in a terminal. The
  // caller's own words in it are cut short and stripped of control characters.
  if (primaryType !== 'TransferWithAuthorization') {
    refuse(`only payment authorizations are signed, not "${plain(primaryType, 40)}"`)
  }

  // The caller's type list must be exactly ours. A different list under the
  // same name would be a different message wearing a payment's label.
  if (!isObject(types)) refuse('types is missing')
  for (const name of Object.keys(types)) {
    if (name !== 'TransferWithAuthorization' && name !== 'EIP712Domain') refuse(`unexpected type "${plain(name, 40)}"`)
  }
  const theirs = types.TransferWithAuthorization
  const ours = TRANSFER_TYPES.TransferWithAuthorization
  const sameShape =
    Array.isArray(theirs) &&
    theirs.length === ours.length &&
    theirs.every((f, i) => isObject(f) && f.name === ours[i]?.name && f.type === ours[i]?.type)
  if (!sameShape) refuse('payment fields do not match the standard')

  if (!isObject(domain)) refuse('domain is missing')
  const chainId = Number(toUint(domain.chainId, 'chainId'))
  const contract = toAddress(domain.verifyingContract, 'token contract')
  const token = findToken(chainId, contract)
  if (!token) return refuse(`token ${contract} on chain ${chainId} is not on the list`)
  if (domain.name !== token.name || String(domain.version) !== token.version) {
    refuse('token name or version does not match the listed token')
  }

  if (!isObject(message)) refuse('message is missing')
  const nonce = message.nonce
  if (!isHex(nonce) || size(nonce) !== 32) return refuse('nonce is not 32 bytes')
  const to = toAddress(message.to, 'payee')
  if (to === zeroAddress) refuse('payee is the zero address')

  return {
    token,
    from: toAddress(message.from, 'payer'),
    to,
    value: toUint(message.value, 'value'),
    validAfter: toUint(message.validAfter, 'validAfter'),
    validBefore: toUint(message.validBefore, 'validBefore'),
    nonce,
  }
}

// Rebuild the typed data from a Payment. The signer signs this, not the
// caller's original object, so nothing the caller added can ride along.
export function toTypedData(p: Payment) {
  return {
    domain: {
      name: p.token.name,
      version: p.token.version,
      chainId: p.token.chainId,
      verifyingContract: p.token.address,
    },
    types: TRANSFER_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: p.from,
      to: p.to,
      value: p.value,
      validAfter: p.validAfter,
      validBefore: p.validBefore,
      nonce: p.nonce,
    },
  } as const
}
