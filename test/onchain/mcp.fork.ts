import type { ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { parseUnits, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CLI, usd } from '../helpers.ts'
import { startPaidApi } from '../mock-api.ts'
import { USDC, startAnvil, usdcAbi } from './anvil.ts'
import { runCli } from './cli.ts'

// The agent's path, whole: the official MCP client -> `tagout mcp` -> the
// signer (each its own program) -> a paid API settling on a local copy of
// Base Sepolia. Then the owner's approval of a larger payment, by funding.

const PASS = 'correct horse battery'
const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
const seller = privateKeyToAccount(generatePrivateKey()).address

let chain: Awaited<ReturnType<typeof startAnvil>>
let api: Awaited<ReturnType<typeof startPaidApi>>
let signerProcess: ChildProcess
let agent: Client
let wallet: Address
let vault: Awaited<ReturnType<typeof chain.fundedWallet>>
let price = usd(0.02)

const cli = (args: string[], waitFor?: string) => runCli(dir, args, PASS + '\n', waitFor)
const paidFetch = async () => {
  const result = await agent.callTool({ name: 'paid_fetch', arguments: { url: api.url } })
  return (result.content as { text: string }[])[0]!.text
}

beforeAll(async () => {
  chain = await startAnvil(8549)
  vault = await chain.fundedWallet()
  await chain.giveUsdc(vault.account.address, usd(100))
  const made = await cli(['init', '--vault', vault.account.address, '--rpc', chain.url], 'Next: tagout start')
  wallet = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)?.[1] as Address
  signerProcess = (await cli(['start'], 'socket:')).child
  await chain.giveUsdc(wallet, usd(10))
  api = await startPaidApi({ payTo: seller, price: () => price, asset: USDC, settle: chain.settle })

  agent = new Client({ name: 'test-agent', version: '0.0.0' })
  await agent.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--dir', dir, '--allow-local'], stderr: 'pipe' }))
})

afterAll(async () => {
  await agent?.close()
  signerProcess?.kill('SIGKILL')
  await api?.close()
  chain?.stop()
})

describe('an agent paying through the tool server', () => {
  it('pays a small price, and the money moves on chain', async () => {
    const text = await paidFetch()
    expect(text).toContain('HTTP 200')
    expect(text).toMatch(new RegExp(`Payment: 0\\.02 USDC to ${seller} \\(transaction 0x[0-9a-f]{64}\\)`))
    expect(await chain.balanceOf(seller)).toBe(usd(0.02))
    const status = (await agent.callTool({ name: 'wallet_status', arguments: {} })).content as { text: string }[]
    expect(status[0]!.text).toContain('Balance: 9.98 USDC')
  })

  it('cannot pay $40 on its own; the owner approves from the vault, and then it can, once', async () => {
    price = usd(40) // far above the payment library's own $1 cap and the wallet's limits
    expect(await paidFetch()).toMatch(/^NOT PAID\. The wallet is holding this payment for its owner \(hold #\d+\)/)
    expect(await chain.balanceOf(seller)).toBe(usd(0.02))

    // The owner reads the amount in a terminal and sends it from the vault.
    const shown = (await cli(['holds'])).out
    const amount = parseUnits(/send exactly (\d+\.\d+) USDC/.exec(shown)![1]!, 6)
    const hash = await vault.writeContract({ address: USDC.address, abi: usdcAbi, functionName: 'transfer', args: [wallet, amount] })
    await chain.publicClient.waitForTransactionReceipt({ hash })

    let text = ''
    for (let i = 0; i < 30 && !text.startsWith('HTTP 200'); i++) {
      await new Promise((r) => setTimeout(r, 500))
      text = await paidFetch()
    }
    expect(text).toContain(`Payment: 40 USDC to ${seller}`)
    expect(await chain.balanceOf(seller)).toBe(usd(40.02))
    expect(await paidFetch()).toMatch(/^NOT PAID/) // the approval was for one payment
    expect(await chain.balanceOf(seller)).toBe(usd(40.02))
  })
})
