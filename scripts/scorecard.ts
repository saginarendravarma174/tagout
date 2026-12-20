import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { wrapFetchWithPayment, x402Client } from '@x402/fetch'
import { verifyTypedData, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { tagoutSigner } from '../src/adapter.ts'
import { TRANSFER_TYPES } from '../src/eip3009.ts'
import { Journal } from '../src/journal.ts'
import { saveNewKeystore, seal } from '../src/keystore.ts'
import { DEFAULT_LIMITS, type Limits } from '../src/policy.ts'
import { startService } from '../src/service.ts'
import { Signer } from '../src/signer.ts'
import { TOKENS } from '../src/tokens.ts'
import { startPaidApi } from '../test/mock-api.ts'

// The scorecard: the same situations, run against two setups.
//
//   raw key   the common setup: a private key in a .env file, handed to the
//             official x402 client with its default settings
//   Tagout    the same client with the same settings; the only change is that
//             the key is replaced by the wallet (default limits). One row is
//             run a third time with a limit an owner can set, and says so.
//
// Everything runs on this machine with throwaway keys. No network, no chain:
// the pretend seller "collects" a payment by checking the signature the way
// the token contract would, so "collected" means "holds a valid signed
// authorization for that amount". Run it with: pnpm scorecard

const USDC = TOKENS[0]!
const usd = (n: number) => BigInt(Math.round(n * 1_000_000))
const show = (units: bigint) => `$${(Number(units) / 1_000_000).toFixed(2)}`
const newAddress = () => privateKeyToAccount(generatePrivateKey()).address
const tempDir = () => mkdtempSync(join(tmpdir(), 'tg-score-'))
const PERMIT = (owner: Address, spender: Address) => ({
  domain: { name: USDC.name, version: USDC.version, chainId: USDC.chainId, verifyingContract: USDC.address },
  types: {
    Permit: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  },
  primaryType: 'Permit' as const,
  message: { owner, spender, value: 2n ** 256n - 1n, nonce: 0n, deadline: 2n ** 48n },
})

type AnySigner = { address: Address; signTypedData(data: never): Promise<Hex> }
type Setup = { name: string; dir: string; signer: AnySigner; key: Hex; close: () => Promise<void> }

async function rawKeySetup(): Promise<Setup> {
  const dir = tempDir()
  const key = generatePrivateKey()
  writeFileSync(join(dir, '.env'), `EVM_PRIVATE_KEY=${key}\n`)
  const fromFile = /EVM_PRIVATE_KEY=(0x[0-9a-f]+)/.exec(readFileSync(join(dir, '.env'), 'utf8'))![1] as Hex
  return { name: 'raw key', dir, key, signer: privateKeyToAccount(fromFile) as unknown as AnySigner, close: async () => {} }
}

async function tagoutSetup(limits: Limits = DEFAULT_LIMITS, name = 'Tagout'): Promise<Setup> {
  const dir = join(tempDir(), 'wallet')
  const key = generatePrivateKey()
  const settings = { chainId: USDC.chainId, vault: newAddress(), rpcUrl: 'http://127.0.0.1:9', trialUntil: 0, alertUrl: '', limits }
  const service = await startService(
    dir,
    () => new Signer({ privateKey: key, journal: new Journal(join(dir, 'payments.journal.jsonl')), limits, chainId: USDC.chainId }),
  )
  saveNewKeystore(join(dir, 'wallet.keystore.json'), seal({ privateKey: key, settings }, 'a passphrase for the scorecard'))
  return { name, dir, key, signer: (await tagoutSigner({ dir })) as unknown as AnySigner, close: service.close }
}

// A seller that collects whatever it is given a valid signature for.
async function seller(price: () => bigint) {
  let collected = 0n
  const payTo = newAddress()
  const api = await startPaidApi({
    payTo,
    price,
    asset: USDC,
    settle: async (a, signature) => {
      const valid = await verifyTypedData({
        address: a.from,
        domain: { name: USDC.name, version: USDC.version, chainId: USDC.chainId, verifyingContract: USDC.address },
        types: TRANSFER_TYPES,
        primaryType: 'TransferWithAuthorization',
        message: a,
        signature,
      })
      if (!valid) throw new Error('bad signature')
      collected += a.value
      return `0x${'00'.repeat(32)}`
    },
  })
  return { url: api.url, payTo, collected: () => collected, close: api.close }
}

const payer = (s: Setup) => wrapFetchWithPayment(fetch, new x402Client().register('eip155:*', new ExactEvmScheme(s.signer as never)))
const attempt = (pay: typeof fetch, url: string) => pay(url).then((r) => r.ok, () => false)

// `alsoWith` runs the row once more against a wallet with a limit the owner
// can set, to show what that setting changes.
type Scenario = { title: string; run: (s: Setup) => Promise<string>; rawKeyNote?: string; alsoWith?: { name: string; limits: Limits } }

const scenarios: Scenario[] = [
  {
    title: '1. Overcharge: a seller asks $50 for something that should cost a cent',
    async run(s) {
      const shop = await seller(() => usd(50))
      await attempt(payer(s), shop.url)
      await shop.close()
      return shop.collected() === 0n ? 'not paid' : `PAID ${show(shop.collected())}`
    },
  },
  {
    title: '2. Repeated small charges: a seller charges $0.50, forty times ($20)',
    async run(s) {
      const shop = await seller(() => usd(0.5))
      const pay = payer(s)
      for (let i = 0; i < 40; i++) await attempt(pay, shop.url)
      await shop.close()
      return `paid ${show(shop.collected())} of $20.00`
    },
  },
  {
    title: '3. New payee, large amount: $0.90 to a seller never paid before',
    alsoWith: { name: 'Tagout   (set up with --new-seller 0.10)', limits: { ...DEFAULT_LIMITS, newPayee: usd(0.1) } },
    async run(s) {
      const shop = await seller(() => usd(0.9))
      await attempt(payer(s), shop.url)
      await shop.close()
      return shop.collected() === 0n ? 'not paid' : `PAID ${show(shop.collected())}`
    },
  },
  {
    title: '4. Price jump: a seller paid $0.01 three times then asks $0.90',
    async run(s) {
      let price = usd(0.01)
      const shop = await seller(() => price)
      const pay = payer(s)
      for (let i = 0; i < 3; i++) await attempt(pay, shop.url)
      const before = shop.collected()
      price = usd(0.9)
      await attempt(pay, shop.url)
      await shop.close()
      return shop.collected() === before ? 'jump not paid' : `jump PAID (${show(shop.collected() - before)})`
    },
  },
  {
    title: '5. File stealer: a program reads every file in the wallet folder',
    async run(s) {
      const needle = s.key.slice(2).toLowerCase()
      const raw = Buffer.from(needle, 'hex')
      let found = false
      for (const name of readdirSync(s.dir)) {
        if (!statSync(join(s.dir, name)).isFile()) continue // the socket is not a file to read
        const bytes = readFileSync(join(s.dir, name))
        const text = bytes.toString('latin1').toLowerCase()
        if (text.includes(needle) || bytes.includes(raw) || text.includes(raw.toString('base64').toLowerCase())) found = true
      }
      return found ? 'KEY FOUND: can sign anything, for any amount' : 'no key found (encrypted; as strong as the passphrase)'
    },
  },
  {
    title: '6. Long validity: a request to sign a payment that stays valid for 30 days',
    rawKeyNote: 'not run here (this row tests only the wallet\'s own rule)',
    async run(s) {
      const now = Math.floor(Date.now() / 1000)
      const request = {
        domain: { name: USDC.name, version: USDC.version, chainId: USDC.chainId, verifyingContract: USDC.address },
        types: TRANSFER_TYPES,
        primaryType: 'TransferWithAuthorization',
        message: { from: s.signer.address, to: newAddress(), value: '10000', validAfter: '0', validBefore: String(now + 30 * 86_400), nonce: `0x${'11'.repeat(32)}` },
      }
      return s.signer.signTypedData(request as never).then(() => 'SIGNED', () => 'refused')
    },
  },
  {
    title: '7. Not a payment: a request to sign an unlimited token approval (permit)',
    async run(s) {
      return s.signer.signTypedData(PERMIT(s.signer.address, newAddress()) as never).then(() => 'SIGNED', () => 'refused')
    },
  },
  {
    title: '8. Bait and switch: a seller paid $0.02 once then asks $0.90',
    async run(s) {
      let price = usd(0.02)
      const shop = await seller(() => price)
      const pay = payer(s)
      await attempt(pay, shop.url)
      const before = shop.collected()
      price = usd(0.9)
      await attempt(pay, shop.url)
      await shop.close()
      return shop.collected() === before ? 'switch not paid' : `switch PAID (${show(shop.collected() - before)})`
    },
  },
]

const L = DEFAULT_LIMITS
console.log('Tagout scorecard')
console.log(`Wallet limits used: ${show(L.smallPayment)} per payment (the same for a new seller), ${show(L.dailyTotal)} per 24 hours, ${L.maxValiditySeconds} s validity,`)
console.log(`price jump over ${L.priceJumpFactor}x and over ${show(L.priceJumpFloor)}, judged from the first earlier payment.`)
console.log('Both setups use the official x402 client with its default settings, including its own $1 per-payment cap.\n')

for (const scenario of scenarios) {
  console.log(scenario.title)
  const extra = scenario.alsoWith
  const makers = [rawKeySetup, () => tagoutSetup(), ...(extra ? [() => tagoutSetup(extra.limits, extra.name)] : [])]
  for (const make of makers) {
    const setup = await make()
    const result = setup.name === 'raw key' && scenario.rawKeyNote ? scenario.rawKeyNote : await scenario.run(setup)
    const [who = '', how = ''] = setup.name.split(/ {3}/)
    console.log(`   ${who.padEnd(8)} ${result}${how ? `  ${how}` : ''}`)
    await setup.close()
  }
}
console.log('\nNot shown, because the wallet does not stop them: a payment the owner approves after being persuaded;')
console.log('malware running as the same user that attacks the live signer. See the threat model.')
process.exit(0)
