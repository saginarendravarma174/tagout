import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyTypedData, type Address } from 'viem'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ask } from '../src/client.ts'
import { parsePayment, toTypedData } from '../src/eip3009.ts'
import { Journal } from '../src/journal.ts'
import { startFakeChain } from './fake-chain.ts'
import { CLI, OTHER, paymentRequest, usd } from './helpers.ts'

// These tests run the real command-line tool as its own program, the way the
// owner will. The signer and the caller are separate processes here: this
// test process only ever talks to the signer through its socket.

const PASS = 'correct horse battery'
const DEAD_RPC = 'http://127.0.0.1:9' // nothing listens here
// The signer reads its balance before it signs, so a wallet that is expected
// to sign gets a stand-in chain on this machine with $100 in it. These tests
// never touch a network.
let chain: Awaited<ReturnType<typeof startFakeChain>>
beforeAll(async () => void (chain = await startFakeChain(usd(100))))
afterAll(() => chain.close())
const children: ChildProcess[] = []

afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL')
})

type Done = { code: number | null; out: string; err: string }

// Run a command to completion, optionally typing one line into it.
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

// Start the signer and wait until it says it is running.
function startSigner(dir: string, passphrase = PASS): Promise<{ child: ChildProcess; out: () => string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'start', '--dir', dir, '--passphrase-stdin'], { stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => {
      out += c
      if (out.includes('socket:')) resolve({ child, out: () => out })
    })
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => reject(new Error(`signer exited with ${code}: ${err}`)))
    child.stdin.end(passphrase + '\n')
  })
}

const exited = (child: ChildProcess) => new Promise<number | null>((resolve) => child.on('close', resolve))

async function freshWallet(rpc = chain.url): Promise<{ dir: string; address: Address }> {
  const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
  const made = await run(['init', '--dir', dir, '--vault', OTHER, '--rpc', rpc, '--passphrase-stdin'], PASS + '\n')
  expect(made.err).toBe('')
  expect(made.code).toBe(0)
  const address = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)?.[1] as Address
  return { dir, address }
}

describe('the command-line tool', () => {
  it('creates a wallet whose file is private and holds no readable key or settings', async () => {
    const { dir, address } = await freshWallet()
    const file = join(dir, 'wallet.keystore.json')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const text = readFileSync(file, 'utf8')
    expect(JSON.parse(text).address).toBe(address)
    expect(text.toLowerCase()).not.toContain(OTHER.slice(2).toLowerCase())
    expect(text).not.toContain(PASS)
  })

  it('never prints the passphrase and refuses a short one', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
    const short = await run(['init', '--dir', dir, '--vault', OTHER, '--rpc', DEAD_RPC, '--passphrase-stdin'], 'short\n')
    expect(short.code).toBe(1)
    expect(short.err).toMatch(/at least 12 characters/)
    expect(existsSync(join(dir, 'wallet.keystore.json'))).toBe(false)

    const made = await run(['init', '--dir', dir, '--vault', OTHER, '--rpc', DEAD_RPC, '--passphrase-stdin'], PASS + '\n')
    expect(made.out + made.err).not.toContain(PASS)
  })

  it('will not create a second wallet over an existing one', async () => {
    const { dir, address } = await freshWallet()
    const again = await run(['init', '--dir', dir, '--vault', OTHER, '--rpc', DEAD_RPC, '--passphrase-stdin'], PASS + '\n')
    expect(again.code).toBe(1)
    expect(again.err).toMatch(/already exists/)
    expect(JSON.parse(readFileSync(join(dir, 'wallet.keystore.json'), 'utf8')).address).toBe(address)
  })

  it('signs for a caller in a different process, and records it', async () => {
    const { dir, address } = await freshWallet()
    await startSigner(dir)
    const socket = join(dir, 'signer.sock')

    expect(await ask(socket, { method: 'address' })).toEqual({ status: 'address', address })

    const now = Math.floor(Date.now() / 1000)
    const request = paymentRequest(address, { value: usd(0.05).toString(), validBefore: String(now + 300) })
    const reply = await ask(socket, { method: 'sign', params: request })
    expect(reply.status).toBe('signed')
    if (reply.status !== 'signed') return
    expect(await verifyTypedData({ ...toTypedData(parsePayment(request)), address, signature: reply.signature })).toBe(true)

    // A payment above the default $1 limit is held, with no signature.
    const big = paymentRequest(address, { value: usd(3).toString(), validBefore: String(now + 300) })
    expect(await ask(socket, { method: 'sign', params: big })).toEqual({ status: 'held', hold: 1 })

    const status = await run(['status', '--dir', dir])
    expect(status.out).toMatch(/signer\s+running/)
    expect(status.out).toContain(address)
    expect(status.out).toMatch(/balance\s+\$100 /)
    expect(status.out).toMatch(/waiting\s+1 payment\(s\) held for you/)

    // The owner sees what is waiting, and the one amount that approves it.
    const holds = await run(['holds', '--dir', dir])
    expect(holds.out).toMatch(/#1 {2}\$3 to 0x1111/)
    expect(holds.out).toMatch(/paid 1 time\(s\) before, usually \$0\.05/)
    expect(holds.out).toMatch(/send exactly 3\.000\d{3} USDC from your vault/)
    expect(status.out).toMatch(/\$0\.05 passed on its own/)
    expect(status.out).toMatch(/1 signed, 1 held, 0 refused/)

    const journal = await run(['journal', '--dir', dir])
    expect(journal.out).toMatch(/signed\s+\$0\.05 to 0x1111/)
    expect(journal.out).toMatch(/held\s+\$3 to 0x1111.*above the small-payment limit/)
  })

  it('holds even a small payment when it cannot read its balance', async () => {
    const { dir, address } = await freshWallet(DEAD_RPC)
    await startSigner(dir)
    const now = Math.floor(Date.now() / 1000)
    const small = paymentRequest(address, { value: usd(0.05).toString(), validBefore: String(now + 300) })
    expect(await ask(join(dir, 'signer.sock'), { method: 'sign', params: small })).toEqual({ status: 'held', hold: 0 })

    const status = await run(['status', '--dir', dir])
    expect(status.out).toMatch(/balance\s+unknown: the chain endpoint did not answer/)
    expect(status.out).toMatch(/0 signed, 1 held, 0 refused/)
    const journal = await run(['journal', '--dir', dir])
    expect(journal.out).toMatch(/held\s+\$0\.05 to 0x1111.*the balance could not be read/)
  })

  it('will not set up a wallet for Base without a chain endpoint the owner chose', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
    const made = await run(['init', '--dir', dir, '--chain', 'base', '--vault', OTHER, '--passphrase-stdin'], PASS + '\n')
    expect(made.code).toBe(1)
    expect(made.err).toMatch(/Base needs --rpc/)
    expect(existsSync(join(dir, 'wallet.keystore.json'))).toBe(false)

    const named = await run(['init', '--dir', dir, '--chain', 'base', '--vault', OTHER, '--rpc', 'https://base.example', '--passphrase-stdin'], PASS + '\n')
    expect(named.code).toBe(0)
    expect(named.out).toMatch(/network\s+Base \(REAL money\)/)
    expect(named.out).toMatch(/reads\s+https:\/\/base\.example/)
  })

  it('does not let a flood of junk requests fill the journal', async () => {
    const { dir } = await freshWallet()
    await startSigner(dir)
    const socket = join(dir, 'signer.sock')
    for (let i = 0; i < 150; i++) expect(await ask(socket, { method: 'sign', params: { junk: i } })).toEqual({ status: 'refused' })

    const lines = readFileSync(join(dir, 'payments.journal.jsonl'), 'utf8').trim().split('\n')
    expect(lines.length).toBeLessThan(80) // the first 60 or so, and one line about the flood
    expect(lines.filter((l) => l.includes('arriving faster'))).toHaveLength(1)
  })

  it('refuses a payment that is valid on a different chain', async () => {
    const { dir, address } = await freshWallet() // set up for the test network
    await startSigner(dir)
    const now = Math.floor(Date.now() / 1000)
    const request = paymentRequest(address, { value: usd(0.05).toString(), validBefore: String(now + 300) })
    const mainnet = {
      ...request,
      domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
    }
    expect(await ask(join(dir, 'signer.sock'), { method: 'sign', params: mainnet })).toEqual({ status: 'refused' })
  })

  it('holds the first payment to a new seller above the limit set at init', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
    const made = await run(['init', '--dir', dir, '--vault', OTHER, '--rpc', chain.url, '--new-seller', '0.1', '--passphrase-stdin'], PASS + '\n')
    expect(made.code).toBe(0)
    expect(made.out).toContain('$0.1 for the first payment to a seller never paid before')
    const address = /address\s+(0x[0-9a-fA-F]{40})/.exec(made.out)?.[1] as Address
    await startSigner(dir)
    const socket = join(dir, 'signer.sock')
    const now = Math.floor(Date.now() / 1000)
    const asks = (dollars: number) => ask(socket, { method: 'sign', params: paymentRequest(address, { value: usd(dollars).toString(), validBefore: String(now + 300) }) })

    expect(await asks(0.5)).toEqual({ status: 'held', hold: 0 })
    expect((await asks(0.05)).status).toBe('signed')
    const holds = await run(['holds', '--dir', dir])
    expect(holds.out).toMatch(/#0 {2}\$0\.5 to 0x1111/)
    const journal = await run(['journal', '--dir', dir])
    expect(journal.out).toMatch(/held\s+\$0\.5 to 0x1111.*above the limit for a payee never paid before/)
  })

  it('shows the sealed limits and changes them only with the passphrase', async () => {
    const { dir } = await freshWallet()
    const file = join(dir, 'wallet.keystore.json')
    const before = readFileSync(file, 'utf8')

    const shown = await run(['limits', '--dir', dir, '--passphrase-stdin'], PASS + '\n')
    expect(shown.code).toBe(0)
    expect(shown.out).toContain('$1 per payment and $5 per 24 hours pass on their own')
    expect(shown.out).toContain('the same for a seller never paid before')
    expect(shown.out).toContain('asks over 5x its usual price, and over $0.1, waits for you')
    expect(shown.out).not.toContain('Changed')
    expect(readFileSync(file, 'utf8')).toBe(before) // looking writes nothing

    const wrong = await run(['limits', '--dir', dir, '--new-seller', '0.25', '--passphrase-stdin'], 'wrong horse battery\n')
    expect(wrong.code).toBe(1)
    expect(wrong.err).toMatch(/wrong passphrase/)
    expect(readFileSync(file, 'utf8')).toBe(before)

    const changed = await run(['limits', '--dir', dir, '--new-seller', '0.25', '--daily-total', '3', '--passphrase-stdin'], PASS + '\n')
    expect(changed.code).toBe(0)
    expect(changed.out).toContain('$1 per payment and $3 per 24 hours pass on their own')
    expect(changed.out).toContain('$0.25 for the first payment to a seller never paid before')
    expect(changed.out).toContain('Restart the signer')
    expect(readFileSync(file, 'utf8')).not.toMatch(/newPayee|250000/) // still nothing readable in the file

    // Lowering the small-payment limit takes an unnamed new-seller limit down with it.
    const lowered = await run(['limits', '--dir', dir, '--small-payment', '0.2', '--passphrase-stdin'], PASS + '\n')
    expect(lowered.out).toContain('$0.2 per payment')
    expect(lowered.out).toContain('the same for a seller never paid before')

    // A new-seller limit above the small-payment limit, or a value that is not an amount, changes nothing.
    const kept = readFileSync(file, 'utf8')
    const above = await run(['limits', '--dir', dir, '--new-seller', '2', '--passphrase-stdin'], PASS + '\n')
    expect(above.err).toMatch(/new-seller limit cannot exceed/)
    const junk = await run(['limits', '--dir', dir, '--new-seller', '-1', '--passphrase-stdin'], PASS + '\n')
    expect(junk.code).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe(kept)

    // The running signer uses what was sealed: every first payment now waits.
    await run(['limits', '--dir', dir, '--new-seller', '0', '--passphrase-stdin'], PASS + '\n')
    const { address } = { address: JSON.parse(readFileSync(file, 'utf8')).address as Address }
    await startSigner(dir)
    const now = Math.floor(Date.now() / 1000)
    const tiny = paymentRequest(address, { value: '1', validBefore: String(now + 300) })
    expect(await ask(join(dir, 'signer.sock'), { method: 'sign', params: tiny })).toEqual({ status: 'held', hold: 0 })
  })

  it('will not start with the wrong passphrase', async () => {
    const { dir } = await freshWallet()
    await expect(startSigner(dir, 'wrong horse battery')).rejects.toThrow(/wrong passphrase/)
    expect(existsSync(join(dir, 'signer.sock'))).toBe(false)
  })

  it('will not start if the wallet file was edited', async () => {
    const { dir } = await freshWallet()
    const file = join(dir, 'wallet.keystore.json')
    const store = JSON.parse(readFileSync(file, 'utf8'))
    store.address = '0x2222222222222222222222222222222222222222' // try to redirect top-ups
    writeFileSync(file, JSON.stringify(store))
    await expect(startSigner(dir)).rejects.toThrow(/keystore file was changed/)
  })

  it('lets only one signer run per wallet, across processes', async () => {
    const { dir } = await freshWallet()
    await startSigner(dir)
    await expect(startSigner(dir)).rejects.toThrow(/already running/)
    // The first one is unaffected.
    expect((await ask(join(dir, 'signer.sock'), { method: 'address' })).status).toBe('address')
  })

  it('cleans up when stopped, and says so in status', async () => {
    const { dir } = await freshWallet()
    const { child } = await startSigner(dir)
    child.removeAllListeners('close')
    child.kill('SIGTERM')
    expect(await exited(child)).toBe(0)
    expect(existsSync(join(dir, 'signer.sock'))).toBe(false)
    expect(existsSync(join(dir, 'signer.lock'))).toBe(false)

    const status = await run(['status', '--dir', dir])
    expect(status.out).toMatch(/NOT running/)
    expect(status.out).toMatch(/not verified/)
  })

  it('shows a journal entry on one line, whatever a caller put in it', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
    mkdirSync(dir, { mode: 0o700 })
    // An entry as an older version could have written it: the caller's words, unfiltered.
    const forged = `2027-01-01T00:00:00Z  signed  $0.01 to ${OTHER}`
    new Journal(join(dir, 'payments.journal.jsonl')).append('refused', 1_800_000_000, `not "Permit\u001b[2J\u001b[H\n${forged}"`, null)

    const shown = await run(['journal', '--dir', dir])
    expect(shown.code).toBe(0)
    expect(shown.out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/) // no control characters but the final line break
    expect(shown.out.trimEnd().split('\n')).toHaveLength(1)
    expect(shown.out).toMatch(/^2027-01-15T08:00:00Z  refused /)
  })

  it('shows no held payment from something on the socket that is not the signer', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'tg-')), 'w')
    mkdirSync(dir, { mode: 0o700 })
    const hold = { id: 1, payee: `\u001b[2J${OTHER}`, value: '3000000', approve: '40000000', expiresAt: 1_900_000_000 }
    const fake = createServer((socket) => socket.on('data', () => socket.end(JSON.stringify({ status: 'holds', holds: [hold] }) + '\n')))
    await new Promise<void>((r) => fake.listen(join(dir, 'signer.sock'), r))
    try {
      const shown = await run(['holds', '--dir', dir])
      expect(shown.code).toBe(1)
      expect(shown.out).toBe('')
      expect(shown.err).toMatch(/is not the signer/)
    } finally {
      fake.close()
    }
  })
})
