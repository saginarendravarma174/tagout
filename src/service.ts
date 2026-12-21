import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import type { Address, Hex } from 'viem'
import type { Signer } from './signer.ts'

// The service: how other programs reach the signer.
//
// It listens on a Unix socket, which is a file, not a network port. A web
// page, another machine or another user account cannot connect to it. Access
// is controlled by file permissions: the folder is open only to the owner
// (0700) and so is the socket (0600).
//
// Limit: any program running as the same user can connect. That is expected.
// The signer treats every caller as untrusted, and the rules and the small
// balance are what bound a hostile caller. Plain Node cannot ask the system
// which user is on the other end of a socket, so the file permissions are the
// only check on who connects.

export const MAX_REQUEST_BYTES = 16 * 1024 // a real payment request is under 2 KB
const MAX_SOCKET_PATH_BYTES = 103 // macOS limit for a Unix socket path

// What a caller is told. Deliberately little: a caller learns whether it got a
// signature, never which rule stopped it. The reasons go to the journal, which
// is for the owner. The cost is that a legitimate script must look in the
// journal to learn why a payment was held.
//
// A held payment comes back with a hold number, so the script can tell its
// user which line of `tagout holds` to look at. `hold` is null when too many
// payments are already waiting and this one was not offered for approval.
export type Reply =
  | { status: 'signed'; signature: Hex }
  | { status: 'held'; hold: number | null }
  | { status: 'refused' }
  | { status: 'address'; address: Address }
  | { status: 'holds'; holds: HoldView[] }
  | { status: 'balance'; balance: string | null; problem: string | null }
  | { status: 'mode'; trialUntil: number | null }
  | { status: 'error' }

// A waiting payment as shown to the owner. It repeats what the journal file
// already says, so sending it over the socket gives a caller nothing new.
export type HoldView = { id: number; payee: Address; value: string; approve: string; expiresAt: number }

export type Service = { socketPath: string; address: Address; signer: Signer; close: () => Promise<void> }
export type Options = {
  timeoutMs?: number
  maxConnections?: number
  // Reads the wallet's balance from the chain; null when it cannot be read.
  balance?: () => Promise<{ balance: bigint | null; problem: string | null }>
}

// The folder must be a real directory, owned by this user, closed to everyone
// else. Refuse to start otherwise: do not quietly "fix" a folder someone else
// may have prepared.
export function checkFolder(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir) // lstat: a symlink is not accepted as the folder
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`)
  if (st.uid !== process.getuid?.()) throw new Error(`${dir} belongs to another user`)
  if ((st.mode & 0o077) !== 0) throw new Error(`${dir} is open to other users; run: chmod 700 ${dir}`)
}

function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0) // signal 0 checks existence without sending anything
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' // exists, but not ours
  }
}

// Only one signer may run per folder. Two would each keep their own running
// total and together let through more than the daily limit.
// "wx" creates the file only if it does not exist, in one step.
// Limit: if the system reuses a dead signer's process id for another program,
// the stale lock must be removed by hand.
export function takeLock(lockPath: string): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      writeSync(fd, String(process.pid))
      closeSync(fd)
      return
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const pid = Number(readFileSync(lockPath, 'utf8').trim())
      if (isRunning(pid)) throw new Error(`a signer is already running here (process ${pid})`)
      unlinkSync(lockPath) // left behind by a signer that died
    }
  }
  throw new Error('could not take the signer lock')
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

// One request in, one reply out. Anything unexpected ends without a signature.
async function answer(signer: Signer, line: string, options: Options): Promise<Reply> {
  let request: unknown
  try {
    request = JSON.parse(line)
  } catch {
    return { status: 'refused' }
  }
  if (!isObject(request)) return { status: 'refused' }

  if (request.method === 'address') return { status: 'address', address: signer.address }
  if (request.method === 'holds') {
    const holds = signer.holds().map((h) => ({
      id: h.id,
      payee: h.payee,
      value: h.value.toString(),
      approve: h.approve.toString(),
      expiresAt: h.expiresAt,
    }))
    return { status: 'holds', holds }
  }
  if (request.method === 'mode') return { status: 'mode', trialUntil: signer.trialUntil() }
  if (request.method === 'balance') {
    const read = await options.balance?.().catch(() => null)
    return { status: 'balance', balance: read?.balance?.toString() ?? null, problem: read ? read.problem : 'not available' }
  }
  if (request.method !== 'sign') return { status: 'refused' }

  try {
    const result = await signer.handle(request.params)
    if (result.status === 'signed') return { status: 'signed', signature: result.signature }
    if (result.status === 'held') return { status: 'held', hold: result.hold?.id ?? null }
    return { status: 'refused' }
  } catch {
    return { status: 'error' }
  }
}

function serve(signer: Signer, socket: Socket, options: Options): void {
  const timeoutMs = options.timeoutMs ?? 5_000
  let buffered = ''
  let answered = false
  socket.setEncoding('utf8')
  socket.setTimeout(timeoutMs, () => socket.destroy()) // a silent caller is dropped
  // So is one that keeps typing and never finishes. Without this, a caller
  // sending a byte now and then could keep a connection for hours, and a few
  // dozen of them would use up every connection the signer accepts.
  const deadline = setTimeout(() => {
    if (!answered) socket.destroy()
  }, timeoutMs)
  socket.on('close', () => clearTimeout(deadline))
  socket.on('error', () => socket.destroy())
  socket.on('data', (chunk: string) => {
    if (answered) return
    buffered += chunk
    if (Buffer.byteLength(buffered) > MAX_REQUEST_BYTES) return void socket.destroy()
    const end = buffered.indexOf('\n')
    if (end < 0) return
    answered = true // one request per connection; anything after it is ignored
    void answer(signer, buffered.slice(0, end), options).then((reply) => socket.end(JSON.stringify(reply) + '\n'))
  })
}

// Start listening in `dir`. Throws if the folder is unsafe or a signer is
// already running there.
//
// The signer is built by `makeSigner` only after the lock is held. That way
// the journal is read when no other signer can still be adding to it.
export async function startService(dir: string, makeSigner: () => Signer, options: Options = {}): Promise<Service> {
  const socketPath = join(dir, 'signer.sock')
  const lockPath = join(dir, 'signer.lock')
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) throw new Error(`socket path is too long: ${socketPath}`)

  checkFolder(dir)
  takeLock(lockPath)

  try {
    const signer = makeSigner()
    if (existsSync(socketPath)) unlinkSync(socketPath) // we hold the lock, so it is stale
    const server = createServer((socket) => serve(signer, socket, options))
    server.maxConnections = options.maxConnections ?? 32

    // Create the socket already closed to others, so there is no moment when
    // it is open. The chmod afterwards is a second check, not the protection.
    const previous = process.umask(0o177)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, resolve)
      })
    } finally {
      process.umask(previous)
    }
    chmodSync(socketPath, 0o600)

    return {
      socketPath,
      address: signer.address,
      signer,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => {
            for (const p of [socketPath, lockPath]) if (existsSync(p)) unlinkSync(p)
            resolve()
          })
        }),
    }
  } catch (e) {
    if (existsSync(lockPath)) unlinkSync(lockPath)
    throw e
  }
}
