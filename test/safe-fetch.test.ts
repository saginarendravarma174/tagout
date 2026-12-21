import { lookup } from 'node:dns/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Blocked, resolveTarget, safeFetch } from '../src/safe-fetch.ts'

// None of these tests leave this machine: the addresses are written as
// numbers, or resolve from the local hosts file.

const servers: Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
})

async function localServer(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('where an agent-chosen address may lead', () => {
  it('refuses this machine and private networks, however the address is written', async () => {
    const refused = [
      'https://127.0.0.1/',
      'https://localhost/',
      'https://[::1]/',
      'https://10.1.2.3/',
      'https://172.16.0.9/',
      'https://192.168.1.1/',
      'https://169.254.169.254/latest/meta-data/', // cloud metadata service
      'https://100.64.0.1/',
      'https://0.0.0.0/',
      'https://2130706433/', // 127.0.0.1 as one number
      'https://0x7f.1/', // 127.0.0.1 in hex
      'https://[::ffff:127.0.0.1]/', // IPv4 inside IPv6
      'https://[::ffff:a00:1]/', // 10.0.0.1 inside IPv6
      'https://[fd00::1]/',
      'https://[fe80::1]/',
      'https://[2002:7f00:1::]/', // 127.0.0.1 inside a 6to4 address
      'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/', // Teredo, another tunnel that carries an IPv4 address
      'https://[64:ff9b:1::a00:1]/', // 10.0.0.1 through a local translator
      'https://[::127.0.0.1]/', // the old way of writing IPv4 inside IPv6
    ]
    for (const address of refused) {
      await expect(resolveTarget(new URL(address)), address).rejects.toThrow(/private network/)
    }
  })

  it('refuses plain http and addresses that carry a password', async () => {
    await expect(resolveTarget(new URL('http://1.1.1.1/'))).rejects.toThrow(/only https/)
    await expect(resolveTarget(new URL('ftp://1.1.1.1/'))).rejects.toThrow(/only https/)
    await expect(resolveTarget(new URL('file:///etc/passwd'))).rejects.toThrow(/only https/)
    await expect(resolveTarget(new URL('https://user:secret@1.1.1.1/'))).rejects.toThrow(/user name or password/)
  })

  it('allows a public address', async () => {
    expect(await resolveTarget(new URL('https://1.1.1.1/'))).toEqual({ address: '1.1.1.1', family: 4 })
    expect(await resolveTarget(new URL('https://[2606:4700:4700::1111]/'))).toEqual({ address: '2606:4700:4700::1111', family: 6 })
  })

  it('allows this machine only when the owner has said so', async () => {
    expect(await resolveTarget(new URL('http://127.0.0.1:8080/'), true)).toEqual({ address: '127.0.0.1', family: 4 })
    await expect(resolveTarget(new URL('file:///etc/passwd'), true)).rejects.toThrow(/only https/)
  })
})

describe('the fetch itself', () => {
  it('fetches, sending the method, headers and body it was given', async () => {
    const base = await localServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`${req.method} ${req.url} ${req.headers['x-test']} ${body}`)
      })
    })
    const answer = await safeFetch(new Request(`${base}/a?b=1`, { method: 'POST', headers: { 'x-test': 'yes' }, body: 'hello' }), { allowLocal: true })
    expect(answer.status).toBe(200)
    expect(await answer.text()).toBe('POST /a?b=1 yes hello')
  })

  it('reaches a name through the address it checked', async () => {
    const base = await localServer((_req, res) => res.end('ok'))
    const answer = await safeFetch(new Request(base.replace('127.0.0.1', 'localhost')), { allowLocal: true })
    expect(await answer.text()).toBe('ok')
  })

  // `localhost` usually has an IPv4 and an IPv6 address, in an order that
  // differs between machines. Whichever comes first, a server that listens on
  // only one of them must still be reached, so one of these two servers is
  // always behind the second address.
  it('tries the next checked address when the first does not answer', async () => {
    const found = await lookup('localhost', { all: true })
    if (!found.some((a) => a.family === 4) || !found.some((a) => a.family === 6)) return // one address only: nothing to try next
    for (const host of ['127.0.0.1', '::1']) {
      const server = createServer((_req, res) => res.end(`ok from ${host}`))
      servers.push(server)
      await new Promise<void>((r) => server.listen(0, host, r))
      const port = (server.address() as AddressInfo).port
      const answer = await safeFetch(new Request(`http://localhost:${port}/`), { allowLocal: true })
      expect(await answer.text()).toBe(`ok from ${host}`)
    }
  })

  it('does not follow a redirect', async () => {
    let hits = 0
    const base = await localServer((req, res) => {
      hits += 1
      if (req.url === '/start') return void res.writeHead(302, { location: '/secret' }).end()
      res.end('should not be reached')
    })
    const answer = await safeFetch(new Request(`${base}/start`), { allowLocal: true })
    expect(answer.status).toBe(302)
    expect(answer.headers.get('location')).toBe('/secret')
    expect(hits).toBe(1)
  })

  it('refuses without asking the server when local addresses are not allowed', async () => {
    let hits = 0
    const base = await localServer((_req, res) => {
      hits += 1
      res.end('x')
    })
    await expect(safeFetch(new Request(base))).rejects.toBeInstanceOf(Blocked)
    await expect(safeFetch(new Request(base.replace('http:', 'https:')))).rejects.toThrow(/private network/)
    expect(hits).toBe(0)
  })

  it('gives up on an answer that is too large', async () => {
    const base = await localServer((_req, res) => res.end('x'.repeat(5000)))
    await expect(safeFetch(new Request(base), { allowLocal: true, maxBytes: 1000 })).rejects.toThrow(/larger than 1000 bytes/)
  })

  it('gives up on a server that does not answer in time', async () => {
    const base = await localServer(() => {}) // never answers
    await expect(safeFetch(new Request(base), { allowLocal: true, timeoutMs: 200 })).rejects.toThrow()
  })
})
