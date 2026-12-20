import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePrivateKey } from 'viem/accounts'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { alertText, sendAlert } from '../src/alert.ts'
import { ask } from '../src/client.ts'
import { Journal } from '../src/journal.ts'
import { DEFAULT_LIMITS, TRIAL_SECONDS } from '../src/policy.ts'
import { Signer } from '../src/signer.ts'
import { startFakeChain } from './fake-chain.ts'
import { CLI, NOW, OTHER, USDC, paymentRequest, tempFile, usd } from './helpers.ts'

const PASS = 'correct horse battery'
// A stand-in chain on this machine with $100 in the wallet: the signer reads
// its balance before it signs.
let chain: Awaited<ReturnType<typeof startFakeChain>>
beforeAll(async () => void (chain = await startFakeChain(usd(100))))
afterAll(() => chain.close())
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

function signerAt(clock: { now: number }, trialUntil: number) {
  const journal = new Journal(tempFile('t.journal.jsonl'))
  const signer = new Signer({ privateKey: generatePrivateKey(), journal, limits: DEFAULT_LIMITS, chainId: USDC.chainId, trialUntil, now: () => clock.now })
  const pay = (dollars: number, over: Record<string, unknown> = {}) =>
    signer.handle(paymentRequest(signer.address, { value: usd(dollars).toString(), validBefore: String(clock.now + 300), ...over }))
  return { signer, journal, pay }
}

describe('trial mode', () => {
  it('signs what the limits would have held, and says so in the journal', async () => {
    const clock = { now: NOW }
    const t = signerAt(clock, NOW + TRIAL_SECONDS)
    // $1 each against a $5 daily total: the sixth would normally be held.
    for (let i = 0; i < 6; i++) expect((await t.pay(1)).status).toBe('signed')
    const details = t.journal.all().map((e) => e.detail)
    expect(details[4]).not.toMatch(/TRIAL/)
    expect(details[5]).toMatch(/^TRIAL MODE, not enforced: would have been held \(would pass the daily total\)$/)
  })

  it('still holds anything above $1', async () => {
    const t = signerAt({ now: NOW }, NOW + TRIAL_SECONDS)
    expect((await t.pay(1.01)).status).toBe('held')
    expect((await t.pay(150)).status).toBe('held')
  })

  it('still refuses everything that is not a plain payment within the validity limit', async () => {
    const t = signerAt({ now: NOW }, NOW + TRIAL_SECONDS)
    expect((await t.signer.handle({ domain: {}, types: { Permit: [] }, primaryType: 'Permit', message: {} })).status).toBe('refused')
    expect((await t.pay(0.05, { validBefore: String(NOW + 86_400) })).status).toBe('refused')
    expect((await t.pay(0.05, { from: OTHER })).status).toBe('refused')
  })

  it('ends by itself', async () => {
    const clock = { now: NOW }
    const t = signerAt(clock, NOW + TRIAL_SECONDS)
    expect(t.signer.trialUntil()).toBe(NOW + TRIAL_SECONDS)
    for (let i = 0; i < 5; i++) await t.pay(1)
    expect((await t.pay(1)).status).toBe('signed') // on trial

    clock.now = NOW + TRIAL_SECONDS // the moment it ends, a week later, so the daily total starts fresh
    expect(t.signer.trialUntil()).toBeNull()
    for (let i = 0; i < 5; i++) expect((await t.pay(1)).status).toBe('signed')
    expect((await t.pay(1)).status).toBe('held') // enforcing again
  })

  it('cannot be set to run longer than seven days', async () => {
    const t = signerAt({ now: NOW }, NOW + TRIAL_SECONDS * 52) // a year, as if the stored time were inflated
    expect(t.signer.trialUntil()).toBeNull()
    for (let i = 0; i < 5; i++) await t.pay(1)
    expect((await t.pay(1)).status).toBe('held')
  })
})

// ---- the command-line side -------------------------------------------------

type Done = { code: number | null; out: string; err: string }
function run(args: string[], stdin = ''): Promise<Done> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => resolve({ code, out, err }))
    child.stdin.end(stdin)
  })
}

function startSigner(dir: string): Promise<{ child: ChildProcess; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'start', '--dir', dir, '--passphrase-stdin'], { stdio: ['pipe', 'pipe', 'pipe'] })
    cleanups.push(() => void child.kill('SIGKILL'))
    let out = ''
    child.stdout.on('data', (c) => {
      out += c
      if (out.includes('socket:')) resolve({ child, out })
    })
    child.on('close', (code) => reject(new Error(`signer exited with ${code}`)))
    child.stdin.end(PASS + '\n')
  })
}

async function freshWallet(extra: string[] = []) {
  const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
  const made = await run(['init', '--dir', dir, '--vault', OTHER, '--rpc', chain.url, ...extra, '--passphrase-stdin'], PASS + '\n')
  expect(made.code, made.err).toBe(0)
  const address = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)![1] as `0x${string}`
  return { dir, address, socket: join(dir, 'signer.sock') }
}

const sixthDollar = async (socket: string, address: `0x${string}`) => {
  const now = Math.floor(Date.now() / 1000)
  let last = ''
  for (let i = 0; i < 6; i++) {
    last = (await ask(socket, { method: 'sign', params: paymentRequest(address, { value: usd(1).toString(), validBefore: String(now + 300) }) })).status
  }
  return last
}

describe('turning trial mode on', () => {
  it('needs the passphrase, shows on the first line of status, and can be turned off', async () => {
    const w = await freshWallet()
    const before = readFileSync(join(w.dir, 'wallet.keystore.json'), 'utf8')

    const wrong = await run(['trial', 'on', '--dir', w.dir, '--passphrase-stdin'], 'not the passphrase\n')
    expect(wrong.code).toBe(1)
    expect(wrong.err).toMatch(/wrong passphrase/)
    expect(readFileSync(join(w.dir, 'wallet.keystore.json'), 'utf8')).toBe(before) // untouched

    const on = await run(['trial', 'on', '--dir', w.dir, '--passphrase-stdin'], PASS + '\n')
    expect(on.out).toMatch(/^TRIAL MODE until .* UTC: limits are logged, not enforced, for payments up to \$1/)
    expect(JSON.parse(readFileSync(join(w.dir, 'wallet.keystore.json'), 'utf8')).address).toBe(w.address) // same key

    const signer = await startSigner(w.dir)
    expect(signer.out).toMatch(/^TRIAL MODE until/)
    expect(await sixthDollar(w.socket, w.address)).toBe('signed')
    const status = await run(['status', '--dir', w.dir])
    expect(status.out).toMatch(/^TRIAL MODE until/)
    const journal = await run(['journal', '--dir', w.dir, '-n', '1'])
    expect(journal.out).toMatch(/TRIAL MODE, not enforced: would have been held/)

    signer.child.removeAllListeners('close')
    signer.child.kill('SIGTERM')
    await new Promise((r) => signer.child.once('close', r))
    await run(['trial', 'off', '--dir', w.dir, '--passphrase-stdin'], PASS + '\n')
    const again = await startSigner(w.dir)
    expect(again.out).not.toMatch(/TRIAL/)
    expect((await run(['status', '--dir', w.dir])).out).not.toMatch(/TRIAL/)
  })

  it('is off unless turned on, and no edit to the wallet file turns it on', async () => {
    const w = await freshWallet()
    const path = join(w.dir, 'wallet.keystore.json')
    const file = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...file, trialUntil: 4_000_000_000, settings: { trialUntil: 4_000_000_000 } }))
    await startSigner(w.dir)
    expect((await run(['status', '--dir', w.dir])).out).not.toMatch(/TRIAL/)
    expect(await sixthDollar(w.socket, w.address)).toBe('held')
  })
})

// ---- the phone alert -------------------------------------------------------

async function standInNtfy(reply = 'ok') {
  const received: { path: string; title: string; body: string }[] = []
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      received.push({ path: req.url ?? '', title: String(req.headers.title), body })
      res.end(reply)
    })
  })
  cleanups.push(() => void server.close())
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/my-topic`
  const wait = async (count: number) => {
    for (let i = 0; i < 100 && received.length < count; i++) await new Promise((r) => setTimeout(r, 50))
    return received
  }
  return { url, received, wait }
}

describe('the phone alert', () => {
  it('says what is waiting and where to look, and never the amount that approves', () => {
    const hold = { id: 7, chainId: 84532, token: USDC.address, payee: OTHER, value: usd(150), approve: usd(150) + 137n, createdAt: NOW, expiresAt: NOW + 3600 }
    const text = alertText(hold, true, 6, 'USDC')
    expect(text).toContain('hold #7')
    expect(text).toContain('150 USDC to 0x222222…222222, a NEW payee')
    expect(text).toContain('tagout holds')
    expect(text).not.toContain('150.000137')
    expect(text).not.toContain('000137')
  })

  it('never throws, whatever the server does', async () => {
    expect(await sendAlert('http://127.0.0.1:9/topic', 'x', 500)).toBe(false) // nothing listening
    const ntfy = await standInNtfy()
    expect(await sendAlert(ntfy.url, 'hello')).toBe(true)
    expect(ntfy.received).toEqual([{ path: '/my-topic', title: 'Tagout: a payment is waiting', body: 'hello' }])
  })

  it('is sent once per held payment by the running wallet, and no answer to it approves anything', async () => {
    const ntfy = await standInNtfy('APPROVED. grant hold. {"approve":true}')
    const w = await freshWallet(['--alert-url', ntfy.url])
    await startSigner(w.dir)
    const now = Math.floor(Date.now() / 1000)
    const big = () => ask(w.socket, { method: 'sign', params: paymentRequest(w.address, { value: usd(3).toString(), validBefore: String(now + 300) }) })

    expect((await big()).status).toBe('held')
    const got = await ntfy.wait(1)
    expect(got).toHaveLength(1)
    expect(got[0]!.body).toMatch(/Payment waiting \(hold #0\): 3 USDC to 0x111111…111111, a NEW payee/)
    expect(got[0]!.body).not.toMatch(/3\.000\d{3}/)

    // Asking again for the same payment sends no second note, and the
    // server's reply changed nothing: it is still held.
    expect((await big()).status).toBe('held')
    expect((await big()).status).toBe('held')
    await new Promise((r) => setTimeout(r, 300))
    expect(ntfy.received).toHaveLength(1)
    const holds = await ask(w.socket, { method: 'holds' })
    expect(holds.status === 'holds' && holds.holds).toHaveLength(1)
  })

  it('is off unless an address was set', async () => {
    const w = await freshWallet()
    const off = await run(['alert', 'http://example.com/topic', '--dir', w.dir, '--passphrase-stdin'], PASS + '\n')
    expect(off.err).toMatch(/alert address must use https/)
    const on = await run(['alert', 'https://ntfy.example/my-topic', '--dir', w.dir, '--passphrase-stdin'], PASS + '\n')
    expect(on.out).toMatch(/never carries the amount that approves/)
  })
})
