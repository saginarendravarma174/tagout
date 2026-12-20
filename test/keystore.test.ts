import { readFileSync, statSync } from 'node:fs'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { loadKeystore, saveNewKeystore, seal, unseal, type Keystore } from '../src/keystore.ts'
import { DEFAULT_LIMITS } from '../src/policy.ts'
import { fromStored, toStored, type Settings } from '../src/settings.ts'
import { OTHER, SELLER, USDC, tempFile, usd } from './helpers.ts'

const FAST = 2 ** 12 // a small scrypt setting so tests run quickly
const settings: Settings = { chainId: USDC.chainId, vault: OTHER, rpcUrl: 'https://sepolia.base.org', trialUntil: 0, alertUrl: '', limits: DEFAULT_LIMITS }
const PASS = 'correct horse battery'

describe('the keystore', () => {
  it('gives the key and the settings back with the right passphrase', () => {
    const key = generatePrivateKey()
    const store = seal({ privateKey: key, settings }, PASS, FAST)
    const opened = unseal(store, PASS)
    expect(opened.privateKey).toBe(key)
    expect(opened.settings).toEqual(settings)
    expect(store.address).toBe(privateKeyToAccount(key).address)
  })

  it('refuses a wrong passphrase', () => {
    const store = seal({ privateKey: generatePrivateKey(), settings }, PASS, FAST)
    expect(() => unseal(store, 'wrong horse battery')).toThrow(/wrong passphrase/)
  })

  it('writes a file that shows neither the key nor the settings, readable only by the owner', () => {
    const key = generatePrivateKey()
    const path = tempFile('w.keystore.json')
    saveNewKeystore(path, seal({ privateKey: key, settings }, PASS, FAST))
    const onDisk = readFileSync(path, 'utf8')
    expect(onDisk).not.toContain(key.slice(2))
    expect(onDisk.toLowerCase()).not.toContain(OTHER.slice(2).toLowerCase()) // the vault address
    expect(onDisk).not.toContain('smallPayment')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(unseal(loadKeystore(path), PASS).privateKey).toBe(key)
  })

  it('never overwrites an existing wallet file', () => {
    const path = tempFile('w.keystore.json')
    const first = seal({ privateKey: generatePrivateKey(), settings }, PASS, FAST)
    saveNewKeystore(path, first)
    expect(() => saveNewKeystore(path, seal({ privateKey: generatePrivateKey(), settings }, PASS, FAST))).toThrow()
    expect(loadKeystore(path).address).toBe(first.address)
  })
})

describe('a keystore file that was edited', () => {
  const key = generatePrivateKey()
  const store = seal({ privateKey: key, settings }, PASS, FAST)
  const flip = (hex: string) => hex.replace(/^./, (c) => (c === '0' ? '1' : '0'))

  it('fails to open when the encrypted part is changed', () => {
    const edited: Keystore = { ...store, cipher: { ...store.cipher, text: flip(store.cipher.text) } }
    expect(() => unseal(edited, PASS)).toThrow(/keystore file was changed/)
  })

  it('fails to open when the address shown in the file is swapped', () => {
    // Someone wants the owner to send top-ups to a different address.
    expect(() => unseal({ ...store, address: SELLER }, PASS)).toThrow(/keystore file was changed/)
  })

  it('cannot have its limits raised by pasting in settings from another wallet', () => {
    // An attacker makes their own keystore with huge limits and a passphrase
    // they know, then swaps the encrypted part into the owner's file.
    const loose: Settings = { ...settings, limits: { ...DEFAULT_LIMITS, smallPayment: usd(1000), dailyTotal: usd(1000) } }
    const theirs = seal({ privateKey: generatePrivateKey(), settings: loose }, PASS, FAST)
    expect(() => unseal({ ...store, cipher: theirs.cipher, kdf: theirs.kdf }, PASS)).toThrow(/keystore file was changed/)
  })

  it('refuses a file that asks for an absurd amount of memory', () => {
    expect(() => unseal({ ...store, kdf: { ...store.kdf, N: 2 ** 30 } }, PASS)).toThrow(/not a keystore/)
  })
})

describe('settings', () => {
  const key = generatePrivateKey()
  const bad = (change: Partial<Settings>) => () => seal({ privateKey: key, settings: { ...settings, ...change } }, PASS, FAST)

  it('refuses settings that make no sense', () => {
    expect(bad({ chainId: 1 })).toThrow(/not supported/)
    expect(bad({ vault: '0x0000000000000000000000000000000000000000' })).toThrow(/vault/)
    expect(bad({ limits: { ...DEFAULT_LIMITS, maxValiditySeconds: 86_400 } })).toThrow(/validity/)
    expect(bad({ limits: { ...DEFAULT_LIMITS, smallPayment: usd(10), dailyTotal: usd(5) } })).toThrow(/daily total/)
    expect(bad({ limits: { ...DEFAULT_LIMITS, newPayee: usd(2) } })).toThrow(/new-seller limit cannot exceed/)
    expect(bad({ limits: { ...DEFAULT_LIMITS, newPayee: -1n } })).toThrow(/negative/)
    expect(bad({ limits: { ...DEFAULT_LIMITS, priceJumpFloor: -1n } })).toThrow(/negative/)
    expect(bad({ limits: { ...DEFAULT_LIMITS, newPayee: 0n } })).not.toThrow()
  })

  it('seals the new-payee limit and the price floor with everything else', () => {
    const chosen: Settings = { ...settings, limits: { ...DEFAULT_LIMITS, newPayee: usd(0.1), priceJumpFloor: usd(0.25) } }
    const store = seal({ privateKey: key, settings: chosen }, PASS, FAST)
    expect(unseal(store, PASS).settings.limits).toEqual(chosen.limits)
  })

  it('a wallet made before those two settings existed keeps behaving as it did', () => {
    const old = toStored({ ...settings, limits: { ...DEFAULT_LIMITS, smallPayment: usd(0.5), priceMemoryMin: 3 } }) as { limits: Record<string, unknown> }
    delete old.limits.newPayee
    delete old.limits.priceJumpFloor
    const limits = fromStored(old).limits
    expect(limits.newPayee).toBe(usd(0.5)) // the same as its small-payment limit
    expect(limits.priceJumpFloor).toBe(0n) // no floor
    expect(limits.priceMemoryMin).toBe(3) // the memory it was made with
  })

  it('reads the chain over https only, except from this machine', () => {
    expect(bad({ rpcUrl: 'http://example.com' })).toThrow(/https/)
    expect(bad({ rpcUrl: 'not a url' })).toThrow(/valid URL/)
    expect(bad({ rpcUrl: 'https://user:secret@example.com' })).toThrow(/user name or password/)
    expect(bad({ rpcUrl: 'http://127.0.0.1:8545' })).not.toThrow()
    expect(bad({ rpcUrl: 'https://example.com/v2/abc' })).not.toThrow()
  })

  it('the alert address follows the same rules, and trial mode is sealed too', () => {
    expect(bad({ alertUrl: 'http://example.com/topic' })).toThrow(/alert address must use https/)
    expect(bad({ alertUrl: 'https://ntfy.sh/my-topic' })).not.toThrow()
    expect(bad({ trialUntil: -5 })).toThrow(/trial/)
    const store = seal({ privateKey: key, settings: { ...settings, trialUntil: 1_900_000_000, alertUrl: 'https://ntfy.sh/my-topic' } }, PASS, FAST)
    expect(JSON.stringify(store)).not.toMatch(/trial|ntfy/) // nothing in the file to edit
    expect(unseal(store, PASS).settings).toMatchObject({ trialUntil: 1_900_000_000, alertUrl: 'https://ntfy.sh/my-topic' })
  })

  it('the chain endpoint is sealed with the key, so it cannot be swapped in the file', () => {
    const store = seal({ privateKey: key, settings: { ...settings, rpcUrl: 'https://example.com/mine' } }, PASS, FAST)
    expect(JSON.stringify(store)).not.toContain('example.com')
    expect(unseal(store, PASS).settings.rpcUrl).toBe('https://example.com/mine')
  })
})
