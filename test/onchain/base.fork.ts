import type { ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { wrapFetchWithPayment, x402Client } from '@x402/fetch'
import { parseEther, parseUnits, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tagoutSigner } from '../../src/adapter.ts'
import { Journal } from '../../src/journal.ts'
import { DEFAULT_LIMITS } from '../../src/policy.ts'
import { Signer } from '../../src/signer.ts'
import { paymentRequest, tempFile, usd } from '../helpers.ts'
import { startPaidApi } from '../mock-api.ts'
import { BASE, startAnvil, usdcAbi, type Authorization } from './anvil.ts'
import { runCli } from './cli.ts'

// The same wallet on a local copy of Base itself, the network real payments
// use. The copy holds the real USDC contract and the real Multicall3, so this
// shows the wallet works against them, with the default limits, start to
// finish. Nothing here is sent to Base and no real money moves: the balances
// are written into the copy.

const USDC = BASE.token
const PASS = 'correct horse battery'
const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
const journalPath = join(dir, 'payments.journal.jsonl')
const seller = privateKeyToAccount(generatePrivateKey()).address
const prices: Record<string, bigint> = { '/cheap': usd(0.02), '/big': usd(3) }

let chain: Awaited<ReturnType<typeof startAnvil>>
let api: Awaited<ReturnType<typeof startPaidApi>>
let signerProcess: ChildProcess
let wallet: Address
let vault: Awaited<ReturnType<typeof chain.fundedWallet>>
let payingFetch: typeof fetch

const cli = (args: string[], waitFor?: string) => runCli(dir, args, PASS + '\n', waitFor)
const send = async (amount: bigint) => {
  const hash = await vault.writeContract({ address: USDC.address, abi: usdcAbi, functionName: 'transfer', args: [wallet, amount] })
  await chain.publicClient.waitForTransactionReceipt({ hash })
}
const tryToPay = (path: string) => payingFetch(new URL(path, api.url).href).then((r) => String(r.status), (e: Error) => e.message)

beforeAll(async () => {
  chain = await startAnvil(8552, BASE)
  vault = await chain.fundedWallet()
  await chain.giveUsdc(vault.account.address, usd(100))
})

afterAll(async () => {
  signerProcess?.kill('SIGKILL')
  await api?.close()
  chain?.stop()
})

describe('on a local copy of Base', () => {
  it('the real USDC contract pays exactly what was signed, to exactly that payee, once', async () => {
    const signer = new Signer({
      privateKey: generatePrivateKey(),
      journal: new Journal(tempFile('base.journal.jsonl')),
      limits: DEFAULT_LIMITS,
      chainId: USDC.chainId,
    })
    const someoneElse = privateKeyToAccount(generatePrivateKey()).address
    const payee = privateKeyToAccount(generatePrivateKey()).address
    await chain.giveUsdc(signer.address, usd(10))

    const now = Math.floor(Date.now() / 1000)
    const request = {
      ...paymentRequest(signer.address, { to: payee, value: usd(0.05).toString(), validBefore: String(now + 300) }),
      domain: { name: USDC.name, version: USDC.version, chainId: USDC.chainId, verifyingContract: USDC.address },
    }
    const result = await signer.handle(request)
    expect(result.status).toBe('signed')
    if (result.status !== 'signed') return

    const signed: Authorization = {
      from: signer.address,
      to: payee,
      value: usd(0.05),
      validAfter: 0n,
      validBefore: BigInt(request.message.validBefore),
      nonce: request.message.nonce,
    }
    const submit = (change: { to?: Address; value?: bigint } = {}) => chain.settle({ ...signed, ...change }, result.signature)

    await expect(submit({ value: usd(5) })).rejects.toThrow()
    await expect(submit({ to: someoneElse })).rejects.toThrow()
    await submit()
    expect(await chain.balanceOf(payee)).toBe(usd(0.05))
    expect(await chain.balanceOf(signer.address)).toBe(usd(9.95))
    await expect(submit()).rejects.toThrow()
  })

  it('a wallet set up for Base pays a small price on its own through the official client', async () => {
    const made = await cli(['init', '--chain', 'base', '--vault', vault.account.address, '--rpc', chain.url], 'Next: tagout start')
    expect(made.out).toMatch(/network\s+Base \(REAL money\)/)
    wallet = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)?.[1] as Address
    signerProcess = (await cli(['start'], 'socket:')).child
    await send(usd(2)) // the float

    api = await startPaidApi({ payTo: seller, price: (path) => prices[path] ?? usd(1000), asset: USDC, settle: chain.settle })
    const client = new x402Client().register('eip155:*', new ExactEvmScheme(await tagoutSigner({ dir })))
    // The payment library's own $1 cap is lifted, as `paid_fetch` does, so the
    // larger price reaches the wallet and the wallet is what holds it.
    client.setSpendControls({ maxAmountPerPayment: false })
    payingFetch = wrapFetchWithPayment(fetch, client)

    expect((await cli(['status'])).out).toMatch(/balance\s+\$2 /) // read through the real Multicall3
    expect(await tryToPay('/cheap')).toBe('200')
    expect(await chain.balanceOf(seller)).toBe(usd(0.02))
  })

  it('holds a larger price until the vault sends the exact amount, then pays it once', async () => {
    expect(await tryToPay('/big')).not.toBe('200')
    const shown = (await cli(['holds'])).out
    const amount = /send exactly (\d+\.\d+) USDC/.exec(shown)?.[1]
    expect(amount, shown).toBeTruthy()
    expect(await chain.balanceOf(seller)).toBe(usd(0.02))

    await send(parseUnits(amount!, 6))
    let last = ''
    for (let i = 0; i < 30 && last !== '200'; i++) {
      last = await tryToPay('/big')
      if (last !== '200') await new Promise((r) => setTimeout(r, 500))
    }
    expect(last).toBe('200')
    expect(await chain.balanceOf(seller)).toBe(usd(3.02))

    expect(await tryToPay('/big')).not.toBe('200') // the approval is spent
    expect(await chain.balanceOf(seller)).toBe(usd(3.02))
  })

  it('sweeps what is left back to the vault', async () => {
    signerProcess.kill('SIGTERM')
    await new Promise((r) => signerProcess.once('close', r))
    await chain.testClient.setBalance({ address: wallet, value: parseEther('0.0001') })
    const inWallet = await chain.balanceOf(wallet)
    const inVault = await chain.balanceOf(vault.account.address)
    expect(inWallet).toBeGreaterThan(0n)

    expect((await cli(['sweep'])).out).toContain(`to your vault ${vault.account.address}`)
    expect(await chain.balanceOf(wallet)).toBe(0n)
    expect(await chain.balanceOf(vault.account.address)).toBe(inVault + inWallet)
  })
})
