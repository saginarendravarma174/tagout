import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Address, Hex } from 'viem'
import { ask } from './client.ts'

// The drop-in replacement for a private key.
//
// A script that pays with the x402 client today does this:
//     const signer = privateKeyToAccount(process.env.EVM_PRIVATE_KEY)
// With Tagout it does this instead, and nothing else changes:
//     const signer = await tagoutSigner()
//
// The object has the two things the payment client needs: the wallet address
// and a way to get a payment signed. It holds no key. Every signature is asked
// for over the local socket, and the signer decides.
//
// It deliberately has no signTransaction and no signMessage. A library that
// asks for those gets an error from the library itself, never a signature.

export type TypedData = {
  domain: Record<string, unknown>
  types: Record<string, unknown>
  primaryType: string
  message: Record<string, unknown>
}

export type TagoutSigner = {
  readonly address: Address
  signTypedData(data: TypedData): Promise<Hex>
}

// Thrown when the wallet does not sign. `status` says which: "held" means the
// owner can approve it from the phone; "refused" means it will never be signed.
export class NotSigned extends Error {
  readonly status: 'held' | 'refused' | 'error'
  readonly hold: number | null // the line to look for in `tagout holds`
  constructor(status: 'held' | 'refused' | 'error', hold: number | null = null) {
    super(
      status === 'held'
        ? hold === null
          ? 'the wallet is holding this payment; too many payments are already waiting for its owner'
          : `the wallet is holding this payment for its owner to approve (hold #${hold}; the owner runs: tagout holds)`
        : status === 'refused'
          ? 'the wallet refused to sign this request'
          : 'the wallet could not handle this request',
    )
    this.name = 'NotSigned'
    this.status = status
    this.hold = hold
  }
}

export async function tagoutSigner(options: { dir?: string } = {}): Promise<TagoutSigner> {
  const dir = options.dir ?? process.env.TAGOUT_DIR ?? join(homedir(), '.tagout')
  const socket = join(dir, 'signer.sock')

  const who = await ask(socket, { method: 'address' })
  if (who.status !== 'address') throw new Error('the wallet did not report its address')

  return {
    address: who.address,
    async signTypedData(data: TypedData): Promise<Hex> {
      // Only the four standard parts are sent, whatever else the caller attached.
      const params = { domain: data.domain, types: data.types, primaryType: data.primaryType, message: data.message }
      const reply = await ask(socket, { method: 'sign', params })
      if (reply.status === 'signed') return reply.signature
      if (reply.status === 'held') throw new NotSigned('held', reply.hold)
      throw new NotSigned(reply.status === 'refused' ? 'refused' : 'error')
    },
  }
}
