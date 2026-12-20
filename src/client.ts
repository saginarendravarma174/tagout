import { createConnection } from 'node:net'
import type { Reply } from './service.ts'

// The caller's side: send one request to the signer, get one reply.
// This file never sees a key. It is all an agent's script needs.

export type Request =
  | { method: 'address' }
  | { method: 'holds' }
  | { method: 'balance' }
  | { method: 'mode' }
  | { method: 'sign'; params: unknown }

// Payment libraries pass amounts as big integers, which JSON cannot carry.
// They are sent as decimal strings, which the signer reads back as numbers.
function toJson(request: Request): string {
  return JSON.stringify(request, (_key, value) => (typeof value === 'bigint' ? value.toString() : value))
}

export function ask(socketPath: string, request: Request, timeoutMs = 10_000): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let buffered = ''
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      socket.destroy()
      fn()
    }

    socket.setEncoding('utf8')
    socket.setTimeout(timeoutMs, () => finish(() => reject(new Error('the signer did not answer in time'))))
    socket.on('connect', () => socket.write(toJson(request) + '\n'))
    socket.on('data', (chunk: string) => {
      buffered += chunk
      const end = buffered.indexOf('\n')
      if (end < 0) return
      finish(() => {
        try {
          resolve(JSON.parse(buffered.slice(0, end)) as Reply)
        } catch {
          reject(new Error('the signer sent an unreadable reply'))
        }
      })
    })
    socket.on('error', (e) => finish(() => reject(new Error(`cannot reach the signer: ${e.message}`))))
    socket.on('close', () => finish(() => reject(new Error('the signer closed the connection without answering'))))
  })
}
