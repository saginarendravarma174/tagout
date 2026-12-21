#!/usr/bin/env node
import { existsSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { formatUnits, getAddress, isAddress, parseUnits, type Address } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { alertText, sendAlert } from './alert.ts'
import { ask } from './client.ts'
import { fundsReader } from './funds.ts'
import { exactAmount } from './holds.ts'
import { Journal, type Entry } from './journal.ts'
import { loadKeystore, replaceKeystore, saveNewKeystore, seal, unseal } from './keystore.ts'
import { DEFAULT_LIMITS, TRIAL_CEILING, TRIAL_SECONDS, median, type Limits } from './policy.ts'
import { checkFolder, startService, takeLock } from './service.ts'
import { DEFAULT_RPC, checkSettings, type Settings } from './settings.ts'
import { DEFAULT_RATE, Signer } from './signer.ts'
import { sweep as sweepToVault } from './sweep.ts'
import { plain } from './text.ts'
import { TOKENS } from './tokens.ts'
import { Watcher, chainReader } from './watcher.ts'

// The owner's tool: create the wallet, start the signer, see what happened.
// Nothing here ever prints the key or the passphrase.

const HELP = `tagout: a spending wallet for AI agents

  tagout init      create the wallet (never overwrites an existing one)
  tagout start     unlock the wallet and run the signer
  tagout status    is it running, its balance, and what was spent in the last 24 hours
  tagout holds     payments waiting for you, and the exact amount that approves each
  tagout journal   show recent requests and what was decided
  tagout sweep     send everything in the wallet back to your vault (signer must be stopped)
  tagout mcp       run as a tool server for an agent (Claude Code, Cursor); holds no key
  tagout trial on|off     try the wallet for 7 days with limits logged, not enforced (max $1 per payment)
  tagout alert <url>|off  send a note to your phone (an ntfy topic) when a payment is held
  tagout limits           show the limits; change them with the three limit options below

  trial, alert and limits need the passphrase, and take effect when the signer is next started.

Options
  --dir <folder>          where the wallet lives (default: ~/.tagout)
  --passphrase-stdin      read the passphrase from standard input, not the terminal
  init and limits:
  --small-payment <usd>   largest payment that passes on its own (default 1)
  --new-seller <usd>      the same, for the first payment to a seller never paid before
                          (default: the same as --small-payment; 0 holds every first payment)
  --daily-total <usd>     most that passes on its own in 24 hours (default 5)
  init only:
  --vault <address>       your own wallet (on your phone) that approves big payments
  --chain <name>          base-sepolia (default, test network) or base
  --rpc <url>             where to read the chain (default on the test network: its public
                          endpoint; on base you must name one)
  --alert-url <url>       an ntfy topic to notify when a payment is held (default: none)
  mcp only:
  --allow-local           let the agent fetch http and private addresses (for testing only)
  journal only:
  -n <count>              how many entries to show (default 20)
`

const CHAINS: Record<string, { id: number; label: string }> = {
  'base-sepolia': { id: 84532, label: 'Base Sepolia (test network, no real money)' },
  base: { id: 8453, label: 'Base (REAL money)' },
}
const MIN_PASSPHRASE = 12
const USDC_DECIMALS = 6

type Flags = {
  dir?: string
  vault?: string
  chain?: string
  'passphrase-stdin'?: boolean
  'small-payment'?: string
  'new-seller'?: string
  'daily-total'?: string
  rpc?: string
  'alert-url'?: string
  'allow-local'?: boolean
  n?: string
  help?: boolean
}

function paths(flags: Flags) {
  const dir = flags.dir ?? process.env.TAGOUT_DIR ?? join(homedir(), '.tagout')
  return {
    dir,
    keystore: join(dir, 'wallet.keystore.json'),
    journal: join(dir, 'payments.journal.jsonl'),
    socket: join(dir, 'signer.sock'),
    lock: join(dir, 'signer.lock'),
  }
}

const usd = (units: bigint | string) => `$${formatUnits(BigInt(units), USDC_DECIMALS)}`

// The limits after applying the options given on the command line. A
// new-seller limit that was not named follows the small-payment limit down,
// so lowering one never leaves the other above it.
function withLimitFlags(limits: Limits, flags: Flags): Limits {
  const dollars = (text: string, what: string) => {
    if (!/^\d+(\.\d{1,6})?$/.test(text)) throw new Error(`${what} must be an amount in dollars, such as 0.25`)
    return parseUnits(text, USDC_DECIMALS)
  }
  const next = { ...limits }
  if (flags['small-payment'] !== undefined) next.smallPayment = dollars(flags['small-payment'], '--small-payment')
  if (flags['daily-total'] !== undefined) next.dailyTotal = dollars(flags['daily-total'], '--daily-total')
  if (flags['new-seller'] !== undefined) next.newPayee = dollars(flags['new-seller'], '--new-seller')
  else if (next.newPayee > next.smallPayment) next.newPayee = next.smallPayment
  return next
}

// The limits in words, for `init` and `limits`.
function limitLines(l: Limits): string {
  const newSeller =
    l.newPayee === 0n
      ? 'every first payment to a seller never paid before waits for you'
      : l.newPayee === l.smallPayment
        ? 'the same for a seller never paid before'
        : `${usd(l.newPayee)} for the first payment to a seller never paid before`
  const jump =
    l.priceJumpFactor === 0n
      ? 'price jumps are not checked'
      : `a seller paid ${l.priceMemoryMin} time(s) or more that asks over ${l.priceJumpFactor}x its usual price` +
        (l.priceJumpFloor > 0n ? `, and over ${usd(l.priceJumpFloor)},` : '') +
        ' waits for you'
  return [
    `${usd(l.smallPayment)} per payment and ${usd(l.dailyTotal)} per 24 hours pass on their own;`,
    `${newSeller};`,
    `${jump};`,
    `nothing is signed that stays valid longer than ${l.maxValiditySeconds} seconds;`,
    'anything held waits for a top-up from the vault',
  ].join('\n            ')
}

// Read one line from standard input (for --passphrase-stdin).
function lineFromStdin(): Promise<string> {
  return new Promise((resolve) => {
    const input = process.stdin
    let buffered = ''
    const finish = (text: string) => {
      input.off('data', onData)
      input.off('end', onEnd)
      input.pause()
      resolve(text.replace(/\r$/, ''))
    }
    const onData = (chunk: string) => {
      buffered += chunk
      const end = buffered.indexOf('\n')
      if (end >= 0) finish(buffered.slice(0, end))
    }
    const onEnd = () => finish(buffered)
    input.setEncoding('utf8')
    input.on('data', onData)
    input.on('end', onEnd)
    input.resume()
  })
}

// Ask on the terminal without showing what is typed.
function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin
    if (!input.isTTY) return reject(new Error('no terminal to ask on; use --passphrase-stdin'))
    process.stderr.write(question)
    input.setRawMode(true)
    input.setEncoding('utf8')
    input.resume()
    let typed = ''
    const finish = () => {
      input.setRawMode(false)
      input.pause()
      input.off('data', onData)
      process.stderr.write('\n')
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(), resolve(typed)
        if (ch === '\u0003') return finish(), reject(new Error('cancelled')) // Ctrl-C
        if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1)
        else typed += ch
      }
    }
    input.on('data', onData)
  })
}

async function newPassphrase(flags: Flags): Promise<string> {
  let passphrase: string
  if (flags['passphrase-stdin']) {
    passphrase = await lineFromStdin()
  } else {
    passphrase = await askHidden(`Choose a passphrase (at least ${MIN_PASSPHRASE} characters): `)
    if ((await askHidden('Type it again: ')) !== passphrase) throw new Error('the two passphrases do not match')
  }
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`the passphrase must be at least ${MIN_PASSPHRASE} characters`)
  return passphrase
}

async function init(flags: Flags): Promise<void> {
  const p = paths(flags)
  checkFolder(p.dir)
  if (existsSync(p.keystore)) throw new Error(`a wallet already exists at ${p.keystore}; init never overwrites one`)

  const chain = CHAINS[flags.chain ?? 'base-sepolia']
  if (!chain) throw new Error(`unknown chain "${flags.chain}"; use base-sepolia or base`)
  // On Base the owner names the endpoint. The wallet believes it about
  // top-ups and the balance, so with real money it should be a deliberate
  // choice; and the public Base endpoint refused the log searches the wallet
  // uses to see top-ups when it was checked on 2026-12-20, so a held payment
  // could not have been approved through it.
  if (chain.id === 8453 && !flags.rpc) {
    throw new Error('Base needs --rpc <address of a Base endpoint you chose>. The wallet reads your top-ups and its balance there, and the public endpoint does not answer the searches it needs.')
  }

  let vaultText = flags.vault
  if (!vaultText) {
    if (!process.stdin.isTTY) throw new Error('pass --vault <address>')
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    vaultText = (await rl.question('Address of your own wallet (the one on your phone): ')).trim()
    rl.close()
  }
  if (!isAddress(vaultText)) throw new Error('that vault address is not valid')
  const vault: Address = getAddress(vaultText)

  const limits = withLimitFlags(DEFAULT_LIMITS, flags)
  const settings: Settings = {
    chainId: chain.id,
    vault,
    rpcUrl: flags.rpc ?? DEFAULT_RPC[chain.id]!,
    trialUntil: 0,
    alertUrl: flags['alert-url'] ?? '',
    limits,
  }
  checkSettings(settings)

  const passphrase = await newPassphrase(flags)
  const store = seal({ privateKey: generatePrivateKey(), settings }, passphrase)
  saveNewKeystore(p.keystore, store)

  console.log(`Spending wallet created.

  address   ${store.address}
  network   ${chain.label}
  vault     ${vault}
  reads     ${settings.rpcUrl}
  limits    ${limitLines(limits)}

Do this now: save the address above as a contact in your phone wallet.
Later, send top-ups only to that saved contact, never to an address copied from this computer.

The passphrase cannot be recovered. If you lose it, whatever is in this wallet is lost,
so keep the balance small.

Next: tagout start`)
}

async function start(flags: Flags): Promise<void> {
  const p = paths(flags)
  if (!existsSync(p.keystore)) throw new Error(`no wallet at ${p.keystore}; run: tagout init`)
  const store = loadKeystore(p.keystore)
  const passphrase = flags['passphrase-stdin'] ? await lineFromStdin() : await askHidden('Passphrase: ')
  const { privateKey, settings } = unseal(store, passphrase)

  // The balance is read from the chain at most once every few seconds,
  // however often callers ask.
  const reader = chainReader(settings, store.address)
  let cached: { at: number; balance: bigint | null; problem: string | null } | null = null
  const balance = async () => {
    if (cached && Date.now() - cached.at < 5_000) return cached
    try {
      if ((await reader.chainId()) !== settings.chainId) throw new Error('the chain endpoint is for another chain')
      cached = { at: Date.now(), balance: await reader.balance(), problem: null }
    } catch (e) {
      const why = e instanceof Error && e.message.includes('another chain') ? e.message : 'the chain endpoint did not answer'
      cached = { at: Date.now(), balance: null, problem: why }
    }
    return cached
  }

  const service = await startService(
    p.dir,
    () =>
      new Signer({
        privateKey,
        journal: new Journal(p.journal),
        limits: settings.limits,
        chainId: settings.chainId,
        trialUntil: settings.trialUntil,
        funds: fundsReader(settings, store.address),
        rate: DEFAULT_RATE,
      }),
    { balance },
  )
  // A held payment starts the watcher; a top-up from the vault of exactly the
  // hold's approval amount funds it.
  const signer = service.signer
  const watcher = new Watcher({
    chainId: settings.chainId,
    reader,
    holds: () => signer.holds(),
    fund: (id, evidence) => signer.fund(id, evidence),
  })
  const token = TOKENS.find((t) => t.chainId === settings.chainId)!
  signer.onHold = (hold, fresh, firstTimePayee) => {
    watcher.wake()
    if (fresh && settings.alertUrl !== '') {
      void sendAlert(settings.alertUrl, alertText(hold, firstTimePayee, token.decimals, token.symbol))
    }
  }

  // Be ready to stop cleanly before saying we are running, so a stop signal
  // that arrives straight away still removes the socket and the lock.
  const stop = () => {
    watcher.stop()
    void service.close().then(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  const trial = signer.trialUntil()
  if (trial !== null) console.log(trialLine(trial))
  console.log(`running: wallet ${service.address} on chain ${settings.chainId}`)
  console.log(`socket:  ${service.socketPath}`)
}

const trialLine = (until: number) =>
  `TRIAL MODE until ${new Date(until * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC: limits are logged, not enforced, for payments up to ${usd(TRIAL_CEILING)}`

// Change a sealed setting. Needs the passphrase; the key stays the same.
async function reseal(flags: Flags, change: (s: Settings) => Settings): Promise<Settings> {
  const p = paths(flags)
  if (!existsSync(p.keystore)) throw new Error(`no wallet at ${p.keystore}; run: tagout init`)
  const passphrase = flags['passphrase-stdin'] ? await lineFromStdin() : await askHidden('Passphrase: ')
  const { privateKey, settings } = unseal(loadKeystore(p.keystore), passphrase)
  const next = change(settings)
  checkSettings(next)
  replaceKeystore(p.keystore, seal({ privateKey, settings: next }, passphrase))
  return next
}

async function trial(flags: Flags, choice: string | undefined): Promise<void> {
  if (choice !== 'on' && choice !== 'off') throw new Error('use: tagout trial on, or: tagout trial off')
  const now = Math.floor(Date.now() / 1000)
  const next = await reseal(flags, (s) => ({ ...s, trialUntil: choice === 'on' ? now + TRIAL_SECONDS : 0 }))
  if (choice === 'off') return console.log('Trial mode is off. Restart the signer for this to take effect.')
  console.log(`${trialLine(next.trialUntil)}
Payments the limits would have held are signed and marked in the journal, so you can see what the limits would do.
Still enforced: only payments are signed, never anything else; nothing above ${usd(TRIAL_CEILING)}; the validity limit.
What can be lost on trial is whatever the wallet holds, so keep that small. It ends by itself after 7 days.
Restart the signer for this to take effect.`)
}

async function alert(flags: Flags, choice: string | undefined): Promise<void> {
  if (!choice) throw new Error('use: tagout alert <ntfy topic address>, or: tagout alert off')
  const next = await reseal(flags, (s) => ({ ...s, alertUrl: choice === 'off' ? '' : choice }))
  if (next.alertUrl === '') return console.log('Alerts are off. Restart the signer for this to take effect.')
  console.log(`A note will be sent to ${next.alertUrl} when a payment is held.
It carries the payee and the price, so whoever runs that server can see them. It never carries the amount that approves.
Restart the signer for this to take effect.`)
}

// Show the sealed limits, or change them. Showing needs the passphrase too:
// the limits are encrypted with the key, and the running signer does not tell
// callers what they are.
async function limits(flags: Flags): Promise<void> {
  const changing = flags['small-payment'] !== undefined || flags['new-seller'] !== undefined || flags['daily-total'] !== undefined
  if (!changing) {
    // Only looking: open the file and write nothing.
    const p = paths(flags)
    if (!existsSync(p.keystore)) throw new Error(`no wallet at ${p.keystore}; run: tagout init`)
    const passphrase = flags['passphrase-stdin'] ? await lineFromStdin() : await askHidden('Passphrase: ')
    return console.log(`  limits    ${limitLines(unseal(loadKeystore(p.keystore), passphrase).settings.limits)}`)
  }
  const next = await reseal(flags, (s) => ({ ...s, limits: withLimitFlags(s.limits, flags) }))
  console.log(`  limits    ${limitLines(next.limits)}`)
  console.log('\nChanged. Restart the signer for this to take effect.')
}

// One journal entry as one line. The journal is a file, and part of an entry
// can be a caller's own words, so what is shown is cut to a length and has no
// control characters: an entry cannot clear the screen or draw a second line
// that looks like another entry.
function describe(e: Entry): string {
  const when = new Date(e.time * 1000).toISOString().replace('.000Z', 'Z')
  const what = e.payment ? `${usd(e.payment.value)} to ${plain(e.payment.to, 42)}` : ''
  const tag = e.kind === 'signed' && e.funded ? 'signed (funded)' : plain(e.kind, 15)
  return [when, tag.padEnd(15), what, plain(e.detail, 400)].filter((s) => s.length > 0).join('  ')
}

async function status(flags: Flags): Promise<void> {
  const p = paths(flags)
  if (!existsSync(p.keystore)) throw new Error(`no wallet at ${p.keystore}; run: tagout init`)

  // The address is only trusted when the running signer reports it, because
  // it comes from the key itself. The copy in the file is shown as unverified.
  const reply = await ask(p.socket, { method: 'address' }, 2_000).catch(() => null)
  if (reply?.status === 'address') {
    const mode = await ask(p.socket, { method: 'mode' }, 2_000).catch(() => null)
    if (mode?.status === 'mode' && mode.trialUntil !== null) console.log(`${trialLine(mode.trialUntil)}\n`)
    if (!isAddress(reply.address)) throw new Error('whatever answers on the wallet\'s socket is not the signer')
    console.log(`signer    running`)
    console.log(`address   ${reply.address}`)
    const b = await ask(p.socket, { method: 'balance' }, 15_000).catch(() => null)
    if (b?.status === 'balance' && b.balance !== null) console.log(`balance   ${usd(b.balance)}  (the most that can be lost from this wallet)`)
    else console.log(`balance   unknown: ${b?.status === 'balance' && b.problem ? plain(b.problem) : 'the signer did not answer'}`)
    const h = await ask(p.socket, { method: 'holds' }, 2_000).catch(() => null)
    if (h?.status === 'holds' && h.holds.length > 0) console.log(`waiting   ${h.holds.length} payment(s) held for you; see: tagout holds`)
  } else {
    console.log(`signer    NOT running (start it with: tagout start)`)
    console.log(`address   ${plain(loadKeystore(p.keystore).address, 42)}  (from the file, not verified)`)
  }

  const now = Math.floor(Date.now() / 1000)
  const journal = new Journal(p.journal)
  const recent = journal.all().filter((e) => e.time > now - 86_400)
  const count = (kind: Entry['kind']) => recent.filter((e) => e.kind === kind).length
  console.log(`last 24h  ${usd(journal.spentLastDay(now))} passed on its own`)
  console.log(`          ${count('signed')} signed, ${count('held')} held, ${count('refused')} refused`)
  console.log(`journal   ${journal.all().length} entries, chain intact`)
  const held = recent.filter((e) => e.kind === 'held')
  if (held.length > 0) {
    console.log(`\nheld in the last 24 hours:`)
    for (const e of held) console.log(`  ${describe(e)}`)
  }
}

// Payments waiting for the owner. The list comes from the running signer, not
// from anything an agent said.
async function holds(flags: Flags): Promise<void> {
  const p = paths(flags)
  const reply = await ask(p.socket, { method: 'holds' }, 2_000).catch(() => null)
  if (reply?.status !== 'holds') {
    throw new Error('the signer is not running; held payments are forgotten when it stops, so the agent must ask again')
  }
  // What is printed here is what the owner acts on, so it is checked for
  // shape first: a payee is an address and an amount is a whole number.
  const wellFormed = (h: (typeof reply.holds)[number]) =>
    Number.isSafeInteger(h?.id) && isAddress(h.payee) && /^\d{1,30}$/.test(h.value) && /^\d{1,30}$/.test(h.approve) && Number.isSafeInteger(h.expiresAt)
  if (!Array.isArray(reply.holds) || !reply.holds.every(wellFormed)) throw new Error('whatever answers on the wallet\'s socket is not the signer')
  if (reply.holds.length === 0) return console.log('nothing is waiting')

  const now = Math.floor(Date.now() / 1000)
  const signed = new Journal(p.journal).all().filter((e) => e.kind === 'signed')
  for (const h of reply.holds) {
    const past = signed.filter((e) => e.payment?.to === h.payee).map((e) => BigInt(e.payment!.value))
    const known = past.length === 0 ? 'NEW payee, never paid before' : `paid ${past.length} time(s) before, usually ${usd(median(past))}`
    console.log(`#${h.id}  ${usd(h.value)} to ${h.payee}`)
    console.log(`     ${known}`)
    console.log(`     to approve: send exactly ${exactAmount(BigInt(h.approve), USDC_DECIMALS)} USDC from your vault to this wallet's saved contact`)
    console.log(`     expires in ${Math.max(1, Math.round((h.expiresAt - now) / 60))} min; to decline, do nothing`)
  }
  console.log(`\nOnly that exact amount approves a payment. The agent then has 15 minutes to pay.`)
}

// Send everything back to the vault. Needs the passphrase and a stopped
// signer, so nothing on the socket can trigger it.
async function sweep(flags: Flags): Promise<void> {
  const p = paths(flags)
  if (!existsSync(p.keystore)) throw new Error(`no wallet at ${p.keystore}; run: tagout init`)
  const store = loadKeystore(p.keystore)
  const passphrase = flags['passphrase-stdin'] ? await lineFromStdin() : await askHidden('Passphrase: ')
  const { privateKey, settings } = unseal(store, passphrase)

  checkFolder(p.dir)
  try {
    takeLock(p.lock) // fails while a signer is running, so the journal has one writer
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}; stop it first, then sweep`)
  }
  try {
    const done = await sweepToVault({ privateKey, settings, journal: new Journal(p.journal) })
    console.log(`swept ${formatUnits(done.amount, done.decimals)} ${done.symbol} to your vault ${settings.vault}`)
    console.log(`transaction ${done.transaction}`)
  } finally {
    if (existsSync(p.lock)) unlinkSync(p.lock)
  }
}

// The tool server an agent talks to. It is loaded only here, on request, so
// the signer process never loads the payment libraries it uses.
async function mcp(flags: Flags): Promise<void> {
  const { serveMcp } = await import('./mcp.ts')
  const { INSTRUCTIONS, walletTools } = await import('./tools.ts')
  const tools = walletTools({ dir: paths(flags).dir, allowLocal: flags['allow-local'] === true })
  await serveMcp(tools, INSTRUCTIONS, process.stdin, process.stdout)
}

function journal(flags: Flags): void {
  const p = paths(flags)
  const count = Number(flags.n ?? 20)
  if (!Number.isInteger(count) || count < 1) throw new Error('-n must be a whole number above zero')
  const entries = new Journal(p.journal).all()
  if (entries.length === 0) return console.log('the journal is empty')
  for (const e of entries.slice(-count)) console.log(describe(e))
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      vault: { type: 'string' },
      chain: { type: 'string' },
      'passphrase-stdin': { type: 'boolean' },
      'small-payment': { type: 'string' },
      'new-seller': { type: 'string' },
      'daily-total': { type: 'string' },
      rpc: { type: 'string' },
      'alert-url': { type: 'string' },
      'allow-local': { type: 'boolean' },
      n: { type: 'string', short: 'n' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const flags: Flags = values
  const command = positionals[0]
  if (flags.help || !command) return console.log(HELP)
  if (command === 'init') return init(flags)
  if (command === 'start') return start(flags)
  if (command === 'status') return status(flags)
  if (command === 'holds') return holds(flags)
  if (command === 'sweep') return sweep(flags)
  if (command === 'journal') return journal(flags)
  if (command === 'mcp') return mcp(flags)
  if (command === 'trial') return trial(flags, positionals[1])
  if (command === 'alert') return alert(flags, positionals[1])
  if (command === 'limits') return limits(flags)
  throw new Error(`unknown command "${command}"; run: tagout --help`)
}

main().catch((e: unknown) => {
  console.error(`tagout: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
