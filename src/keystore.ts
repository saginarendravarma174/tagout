import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { getAddress, isHex, size, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { checkSettings, fromStored, toStored, type Settings } from './settings.ts'

// The keystore: the spending key and the owner's settings, encrypted together
// with a key derived from a passphrase.
//
// - A program that copies this file gets ciphertext, not the key.
// - A program that edits this file (to raise a limit, swap the vault address,
//   or change the address shown) makes it fail to open. AES-GCM detects any
//   change to the encrypted part, and the wallet address is bound to it too.
//
// Limit: once the signer is running, the key is in its memory, and a program
// running as the same user could read it there. The small balance is what
// caps that loss, not this file.

export type Secrets = { privateKey: Hex; settings: Settings }

export type Keystore = {
  version: 2
  address: Address // public. Checked against the key every time the file is opened.
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string; text: string }
}

const MAX_N = 2 ** 20 // refuse a file that asks for an absurd amount of memory

// The address is not secret, but it is included in what GCM authenticates.
function bound(address: Address): Buffer {
  return Buffer.from(`tagout-keystore-v2:${address}`)
}

// N = 2^17 costs roughly a tenth of a second and 128 MB per passphrase guess.
// Tests pass a smaller N to stay fast.
export function seal(secrets: Secrets, passphrase: string, N = 2 ** 17): Keystore {
  if (!isHex(secrets.privateKey) || size(secrets.privateKey) !== 32) throw new Error('private key must be 32 bytes')
  checkSettings(secrets.settings)
  const address = privateKeyToAccount(secrets.privateKey).address
  const salt = randomBytes(32)
  const iv = randomBytes(12)
  const kdf = { name: 'scrypt' as const, N, r: 8, p: 1, salt: salt.toString('hex') }
  const plain = Buffer.from(JSON.stringify({ privateKey: secrets.privateKey, settings: toStored(secrets.settings) }))

  const cipher = createCipheriv('aes-256-gcm', derive(passphrase, kdf), iv)
  cipher.setAAD(bound(address))
  const text = Buffer.concat([cipher.update(plain), cipher.final()])
  return {
    version: 2,
    address,
    kdf,
    cipher: { name: 'aes-256-gcm', iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), text: text.toString('hex') },
  }
}

// Throws on a wrong passphrase or a file that was changed in any way.
export function unseal(store: Keystore, passphrase: string): Secrets {
  const N = store?.kdf?.N
  const shapeOk =
    store?.version === 2 &&
    store.kdf?.name === 'scrypt' &&
    store.cipher?.name === 'aes-256-gcm' &&
    Number.isInteger(N) &&
    N > 1 &&
    N <= MAX_N &&
    (N & (N - 1)) === 0 // scrypt needs a power of two
  if (!shapeOk) throw new Error('not a keystore this version understands')

  let plain: Buffer
  try {
    const decipher = createDecipheriv('aes-256-gcm', derive(passphrase, store.kdf), Buffer.from(store.cipher.iv, 'hex'))
    decipher.setAAD(bound(getAddress(store.address)))
    decipher.setAuthTag(Buffer.from(store.cipher.tag, 'hex'))
    plain = Buffer.concat([decipher.update(Buffer.from(store.cipher.text, 'hex')), decipher.final()])
  } catch {
    throw new Error('wrong passphrase, or the keystore file was changed')
  }

  const inside = JSON.parse(plain.toString('utf8')) as { privateKey: Hex; settings: unknown }
  if (privateKeyToAccount(inside.privateKey).address !== getAddress(store.address)) {
    throw new Error('the keystore address does not match its key')
  }
  return { privateKey: inside.privateKey, settings: fromStored(inside.settings) }
}

function derive(passphrase: string, kdf: Keystore['kdf']): Buffer {
  return scryptSync(passphrase, Buffer.from(kdf.salt, 'hex'), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * kdf.N * kdf.r, // scrypt needs 128 * N * r bytes; allow headroom
  })
}

// "wx": create only, never overwrite. An existing wallet is not replaced by accident.
export function saveNewKeystore(path: string, store: Keystore): void {
  writeFileSync(path, JSON.stringify(store, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
}

// Replace the keystore after its settings changed. The new file is written
// next to the old one and moved into place in one step, so a crash halfway
// leaves the old file intact.
export function replaceKeystore(path: string, store: Keystore): void {
  const fresh = `${path}.new`
  rmSync(fresh, { force: true })
  writeFileSync(fresh, JSON.stringify(store, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(fresh, path)
}

export function loadKeystore(path: string): Keystore {
  return JSON.parse(readFileSync(path, 'utf8')) as Keystore
}
