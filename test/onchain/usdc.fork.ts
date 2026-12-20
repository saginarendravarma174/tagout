import { createPublicClient, domainSeparator, http, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Journal } from '../../src/journal.ts'
import { DEFAULT_LIMITS } from '../../src/policy.ts'
import { Signer } from '../../src/signer.ts'
import { TOKENS } from '../../src/tokens.ts'
import { paymentRequest, tempFile, usd } from '../helpers.ts'
import { USDC, startAnvil, usdcAbi, type Authorization } from './anvil.ts'

// These tests answer one question the fast tests cannot: does the real USDC
// contract accept what the signer produces?

const BASE_USDC = TOKENS[1]!
let chain: Awaited<ReturnType<typeof startAnvil>>

beforeAll(async () => {
  chain = await startAnvil(8546)
})
afterAll(() => chain?.stop())

describe('USDC accepts what the signer signs', () => {
  it('the token details the signer uses match the contracts', async () => {
    const checks = [
      [USDC, chain.publicClient],
      [BASE_USDC, createPublicClient({ chain: base, transport: http('https://mainnet.base.org') })], // one read-only call
    ] as const
    for (const [token, client] of checks) {
      const onChain = await client.readContract({ address: token.address, abi: usdcAbi, functionName: 'DOMAIN_SEPARATOR' })
      const ours = domainSeparator({
        domain: { name: token.name, version: token.version, chainId: token.chainId, verifyingContract: token.address },
      })
      expect(ours, `${token.symbol} on chain ${token.chainId}`).toBe(onChain)
    }
  })

  it('a signed payment moves exactly that amount to exactly that payee, once', async () => {
    const signer = new Signer({
      privateKey: generatePrivateKey(),
      journal: new Journal(tempFile('fork.journal.jsonl')),
      limits: DEFAULT_LIMITS,
      chainId: USDC.chainId,
    })
    const seller = privateKeyToAccount(generatePrivateKey()).address
    const someoneElse = privateKeyToAccount(generatePrivateKey()).address
    await chain.giveUsdc(signer.address, usd(10))

    const now = Math.floor(Date.now() / 1000)
    const request = paymentRequest(signer.address, { to: seller, value: usd(0.05).toString(), validBefore: String(now + 300) })
    const result = await signer.handle(request)
    expect(result.status).toBe('signed')
    if (result.status !== 'signed') return

    const signed: Authorization = {
      from: signer.address,
      to: seller,
      value: usd(0.05),
      validAfter: 0n,
      validBefore: BigInt(request.message.validBefore),
      nonce: request.message.nonce,
    }
    const submit = (change: { to?: Address; value?: bigint } = {}) => chain.settle({ ...signed, ...change }, result.signature)

    // Someone holding the signature cannot change the amount or the payee.
    await expect(submit({ value: usd(5) })).rejects.toThrow()
    await expect(submit({ to: someoneElse })).rejects.toThrow()
    expect(await chain.balanceOf(signer.address)).toBe(usd(10))

    // Submitted as signed, it pays.
    await submit()
    expect(await chain.balanceOf(seller)).toBe(usd(0.05))
    expect(await chain.balanceOf(signer.address)).toBe(usd(9.95))

    // And it cannot be used twice.
    await expect(submit()).rejects.toThrow()
    expect(await chain.balanceOf(seller)).toBe(usd(0.05))
  })
})
