import { chmodSync, mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyTypedData } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { ask } from '../src/client.ts'
import { parsePayment, toTypedData } from '../src/eip3009.ts'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { MAX_REQUEST_BYTES, startService, type Service } from '../src/service.ts'
import { Signer } from '../src/signer.ts'
import { NOW, USDC, paymentRequest, usd } from './helpers.ts'

const running: Service[] = []
afterEach(async () => {
  while (running.length > 0) await running.pop()!.close()
})

function freshDir(): string {
  return join(mkdtempSync(join(tmpdir(), 'tg-')), 'run')
}

async function setup(dir = freshDir(), timeoutMs = 5_000) {
  const journal = new Journal(join(mkdtempSync(join(tmpdir(), 'tg-')), 'j.journal.jsonl'))
  const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, now: () => NOW })
  const service = await startService(dir, () => signer, { timeoutMs })
  running.push(service)
  return { dir, journal, signer, service }
}

// Send raw bytes and collect whatever comes back before the socket closes.
function raw(socketPath: string, bytes: string): Promise<string> {
  return new Promise((resolve) => {
    let got = ''
    const s = createConnection(socketPath, () => s.write(bytes))
    s.setEncoding('utf8')
    s.on('data', (c: string) => (got += c))
    s.on('error', () => resolve(got))
    s.on('close', () => resolve(got))
  })
}

describe('the service', () => {
  it('signs a small payment for a caller that never holds the key', async () => {
    const { signer, service } = await setup()
    const who = await ask(service.socketPath, { method: 'address' })
    expect(who).toEqual({ status: 'address', address: signer.address })

    const request = paymentRequest(signer.address, { value: usd(0.05) }) // a big integer, as payment libraries send
    const reply = await ask(service.socketPath, { method: 'sign', params: request })
    expect(reply.status).toBe('signed')
    if (reply.status !== 'signed') return
    const valid = await verifyTypedData({
      ...toTypedData(parsePayment({ ...request, message: { ...request.message, value: usd(0.05).toString() } })),
      address: signer.address,
      signature: reply.signature,
    })
    expect(valid).toBe(true)
  })

  it('tells the caller that a payment was held or refused, and nothing about why', async () => {
    const { signer, service, journal } = await setup()
    const held = await ask(service.socketPath, { method: 'sign', params: paymentRequest(signer.address, { value: usd(3).toString() }) })
    const refused = await ask(service.socketPath, { method: 'sign', params: { primaryType: 'Permit' } })
    expect(held).toEqual({ status: 'held', hold: 0 }) // a number to look up, and no reason
    expect(refused).toEqual({ status: 'refused' })
    expect(await ask(service.socketPath, { method: 'holds' })).toMatchObject({
      status: 'holds',
      holds: [{ id: 0, payee: '0x1111111111111111111111111111111111111111', value: usd(3).toString() }],
    })
    // No balance reader was given to this service, so it says so and nothing else.
    expect(await ask(service.socketPath, { method: 'balance' })).toEqual({ status: 'balance', balance: null, problem: 'not available' })
    // The owner still gets the reasons, in the journal.
    expect(journal.all().map((e) => [e.kind, e.detail.length > 0])).toEqual([['held', true], ['refused', true]])
  })

  it('keeps the folder and the socket closed to other users', async () => {
    const { dir, service } = await setup()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(service.socketPath).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'signer.lock')).mode & 0o777).toBe(0o600)
  })

  it('refuses to start in a folder that other users can enter', async () => {
    const dir = freshDir()
    mkdirSync(dir, { mode: 0o755 })
    chmodSync(dir, 0o755)
    await expect(setup(dir)).rejects.toThrow(/open to other users/)
  })

  it('refuses to start when the folder is really a link to somewhere else', async () => {
    const real = freshDir()
    mkdirSync(real, { mode: 0o700 })
    const link = join(mkdtempSync(join(tmpdir(), 'tg-')), 'run')
    symlinkSync(real, link)
    await expect(setup(link)).rejects.toThrow(/not a directory/)
  })

  it('lets only one signer run per folder', async () => {
    const { dir } = await setup()
    await expect(setup(dir)).rejects.toThrow(/already running/)
  })

  it('refuses to start while a different live process holds the lock', async () => {
    const dir = freshDir()
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'signer.lock'), String(process.ppid)) // the test runner's parent: alive, and not us
    await expect(setup(dir)).rejects.toThrow(/already running/)
  })

  it('takes over from a signer that died without cleaning up', async () => {
    const dir = freshDir()
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'signer.lock'), '999999999') // no such process
    const { service } = await setup(dir)
    expect((await ask(service.socketPath, { method: 'address' })).status).toBe('address')
  })

  it('frees the folder when it stops', async () => {
    const { dir, service } = await setup()
    await running.pop()!.close()
    await expect(ask(service.socketPath, { method: 'address' })).rejects.toThrow(/cannot reach/)
    await setup(dir) // can start again
  })

  it('holds the daily total when requests arrive at the same moment', async () => {
    const { signer, service } = await setup()
    const replies = await Promise.all(
      Array.from({ length: 12 }, () =>
        ask(service.socketPath, { method: 'sign', params: paymentRequest(signer.address, { value: usd(1).toString() }) }),
      ),
    )
    // $1 each against a $5 daily total: exactly five signatures, however they race.
    expect(replies.filter((r) => r.status === 'signed')).toHaveLength(5)
    expect(replies.filter((r) => r.status === 'held')).toHaveLength(7)
  })

  it('answers junk with a refusal and never a signature', async () => {
    const { service } = await setup()
    expect(await raw(service.socketPath, 'not json\n')).toBe('{"status":"refused"}\n')
    expect(await raw(service.socketPath, '[1,2,3]\n')).toBe('{"status":"refused"}\n')
    expect(await raw(service.socketPath, '{"method":"exportKey"}\n')).toBe('{"status":"refused"}\n')
    expect(await raw(service.socketPath, '{"method":"sign"}\n')).toBe('{"status":"refused"}\n')
  })

  it('answers only the first request on a connection', async () => {
    const { service } = await setup()
    const got = await raw(service.socketPath, '{"method":"address"}\n{"method":"address"}\n')
    expect(got.trim().split('\n')).toHaveLength(1)
  })

  it('drops an oversized request without answering', async () => {
    const { service } = await setup()
    expect(await raw(service.socketPath, 'x'.repeat(MAX_REQUEST_BYTES + 1))).toBe('')
  })

  it('drops a caller that connects and says nothing', async () => {
    const { service } = await setup(freshDir(), 100)
    const started = Date.now()
    expect(await raw(service.socketPath, '{"method":"addr')).toBe('') // never finishes the line
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})
