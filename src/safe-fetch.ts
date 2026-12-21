import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'

// A fetch for addresses chosen by an agent.
//
// The agent decides which address to fetch, and an agent can be tricked. A
// plain fetch would let a hostile page steer it at this machine or the local
// network (a router, a database, a cloud metadata service). So this fetch:
//  - uses https only;
//  - looks the name up once, refuses private, loopback and link-local
//    addresses, and then connects to exactly the address it checked, so the
//    name cannot be pointed somewhere else between the check and the request;
//  - never follows a redirect: the caller gets the 3xx answer and decides;
//  - caps the time and the size of the answer.
// `allowLocal` turns the first two off, for testing against a server on this
// machine. It is off unless the owner starts the tool with --allow-local.

export class Blocked extends Error {}

export type SafeFetchOptions = { allowLocal?: boolean; timeoutMs?: number; maxBytes?: number }

const PRIVATE = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including cloud metadata services
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and broadcast
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4')
}
for (const [net, bits] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['::', 96], // the old way of writing an IPv4 address inside IPv6
  ['64:ff9b::', 96], // addresses that translate to IPv4
  ['64:ff9b:1::', 48], // the same, for a translator on the local network
  ['2001::', 32], // Teredo: a tunnel that carries an IPv4 address
  ['2002::', 16], // 6to4: another one
  ['fc00::', 7], // private
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv6')
}

type Target = { address: string; family: 4 | 6 }

// Decide where a request to `url` may connect, or refuse it. Every address
// returned has passed the check, so the connection may use any of them.
export async function resolveTargets(url: URL, allowLocal = false): Promise<Target[]> {
  if (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:')) throw new Blocked('only https addresses are fetched')
  if (url.username || url.password) throw new Blocked('addresses with a user name or password are not fetched')

  const host = url.hostname.replace(/^\[|\]$/g, '')
  const literal = isIP(host)
  const found: Target[] = literal
    ? [{ address: host, family: literal as 4 | 6 }]
    : (await lookup(host, { all: true }).catch(() => [])).map((a) => ({ address: a.address, family: a.family as 4 | 6 }))
  if (found.length === 0) throw new Blocked(`the name ${host} could not be found`)

  // If any address behind the name is private, refuse: a name that answers
  // with both a public and a private address is not an accident.
  if (!allowLocal && found.some((a) => PRIVATE.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'))) {
    throw new Blocked('addresses on this machine or a private network are not fetched')
  }
  return found
}

// The first address a request to `url` would try.
export async function resolveTarget(url: URL, allowLocal = false): Promise<Target> {
  return (await resolveTargets(url, allowLocal))[0]!
}

function readBody(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    res.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        res.destroy()
        return reject(new Blocked(`the answer was larger than ${maxBytes} bytes`))
      }
      chunks.push(chunk)
    })
    res.on('end', () => resolve(Buffer.concat(chunks)))
    res.on('error', reject)
  })
}

export async function safeFetch(input: Request, options: SafeFetchOptions = {}): Promise<Response> {
  const url = new URL(input.url)
  const targets = await resolveTargets(url, options.allowLocal)
  const body = input.body ? Buffer.from(await input.arrayBuffer()) : null
  const headers: Record<string, string> = {}
  input.headers.forEach((value, name) => (headers[name] = value))

  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = send(url, {
      method: input.method,
      headers,
      agent: false, // a fresh connection every time, to an address checked above
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      // Connect only to the checked addresses, whatever the name says by now.
      // Given the whole list, Node tries the next one when the first does not
      // answer (a name with an IPv6 and an IPv4 address, on a network with one).
      lookup: (_host, opts, done) => {
        const all = typeof opts === 'object' && opts.all
        if (all) (done as (e: null, a: Target[]) => void)(null, targets)
        else (done as (e: null, a: string, f: number) => void)(null, targets[0]!.address, targets[0]!.family)
      },
    })
    req.on('response', resolve)
    req.on('error', reject)
    req.end(body ?? undefined)
  })

  const bytes = await readBody(res, options.maxBytes ?? 1024 * 1024)
  const answerHeaders = new Headers()
  for (const [name, value] of Object.entries(res.headers)) {
    for (const v of Array.isArray(value) ? value : [value ?? '']) answerHeaders.append(name, v)
  }
  const status = res.statusCode ?? 502
  const empty = status === 204 || status === 205 || status === 304 || input.method === 'HEAD'
  return new Response(empty ? null : new Uint8Array(bytes), { status, statusText: res.statusMessage, headers: answerHeaders })
}
