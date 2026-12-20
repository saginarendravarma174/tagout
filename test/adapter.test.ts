import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyTypedData } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { NotSigned, tagoutSigner } from '../src/adapter.ts'
import { parsePayment, toTypedData } from '../src/eip3009.ts'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { startService, type Service } from '../src/service.ts'
import { Signer } from '../src/signer.ts'
import { NOW, USDC, paymentRequest, usd } from './helpers.ts'

const running: Service[] = []
afterEach(async () => {
  while (running.length > 0) await running.pop()!.close()
})

async function setup() {
  const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'run')
  const journal = new Journal(join(mkdtempSync(join(tmpdir(), 'tg-')), 'j.journal.jsonl'))
  const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
  running.push(await startService(dir, () => signer))
  return { dir, signer }
}

describe('the drop-in signer', () => {
  it('has the wallet address and signs a payment, without holding a key', async () => {
    const { dir, signer } = await setup()
    const dropIn = await tagoutSigner({ dir })
    expect(dropIn.address).toBe(signer.address)
    expect(Object.keys(dropIn).sort()).toEqual(['address', 'signTypedData']) // nothing else to misuse

    const request = paymentRequest(signer.address, { value: usd(0.05) }) // a big integer, as payment libraries send
    const signature = await dropIn.signTypedData(request)
    const signed = toTypedData(parsePayment({ ...request, message: { ...request.message, value: usd(0.05).toString() } }))
    expect(await verifyTypedData({ ...signed, address: signer.address, signature })).toBe(true)
  })

  it('throws, saying held or refused, when the wallet does not sign', async () => {
    const { dir, signer } = await setup()
    const dropIn = await tagoutSigner({ dir })
    const held = await dropIn.signTypedData(paymentRequest(signer.address, { value: usd(3).toString() })).catch((e) => e)
    expect(held).toBeInstanceOf(NotSigned)
    expect(held.status).toBe('held')

    const permit = { domain: {}, types: { Permit: [] }, primaryType: 'Permit', message: {} }
    const refused = await dropIn.signTypedData(permit).catch((e) => e)
    expect(refused).toBeInstanceOf(NotSigned)
    expect(refused.status).toBe('refused')
  })

  it('fails clearly when no signer is running', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'run')
    await expect(tagoutSigner({ dir })).rejects.toThrow(/cannot reach the signer/)
  })
})

describe('what the signer process is built from', () => {
  // The process that holds the key should load as little outside code as
  // possible. Payment and agent libraries belong on the caller's side only.
  const CALLER_SIDE_ONLY = ['tools.ts'] // the only files allowed to import other libraries
  const src = join(import.meta.dirname, '..', 'src')
  const files = readdirSync(src).filter((f) => f.endsWith('.ts'))
  const read = (file: string) => readFileSync(join(src, file), 'utf8')

  it('imports only Node itself, viem, and its own files', () => {
    const offenders: string[] = []
    for (const file of files.filter((f) => !CALLER_SIDE_ONLY.includes(f))) {
      for (const match of read(file).matchAll(/from '([^']+)'/g)) {
        const from = match[1]!
        const allowed = from.startsWith('node:') || from === 'viem' || from.startsWith('viem/') || from.startsWith('./')
        if (!allowed) offenders.push(`${file} imports ${from}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('never loads the caller-side files, except when asked to run as a tool server', () => {
    const offenders: string[] = []
    for (const file of files.filter((f) => !CALLER_SIDE_ONLY.includes(f))) {
      for (const side of CALLER_SIDE_ONLY) {
        if (read(file).includes(`from './${side}'`)) offenders.push(`${file} imports ${side}`)
      }
    }
    expect(offenders).toEqual([])

    // The one way in: the `mcp` command loads them on request, and only it does.
    const loads = files.flatMap((f) => [...read(f).matchAll(/import\('([^']+)'\)/g)].map((m) => `${f} -> ${m[1]}`))
    expect(loads.sort()).toEqual(['cli.ts -> ./mcp.ts', 'cli.ts -> ./tools.ts'])
    const mcpCommand = read('cli.ts').split('async function mcp(')[1]!.split('\n}\n')[0]!
    expect(mcpCommand).toContain("import('./tools.ts')")
  })
})
