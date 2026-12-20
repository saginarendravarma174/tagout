import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http'
import type { Address, Hex } from 'viem'
import type { Authorization } from './onchain/anvil.ts'

// A pretend paid API for tests, speaking the x402 protocol.
//
//   GET /data            -> 402 with the price in a PAYMENT-REQUIRED header
//   GET /data + payment  -> checks the payment, settles it, returns the data
//
// It uses the official x402 header encoding, so the real client talks to it
// unchanged. Settlement is handed to `settle`, which the test points at a
// local chain. No outside payment service is involved.

export type PaidApiOptions = {
  payTo: Address
  price: (path: string) => bigint // asked on every request, so a test can change the price, or price by path
  port?: number // default: any free port
  asset: { address: Address; name: string; version: string; chainId: number }
  maxTimeoutSeconds?: number
  settle: (authorization: Authorization, signature: Hex) => Promise<Hex>
  // Optional: give some paths their own payee and their own answer. `base` is the address the request came to.
  page?: (path: string, base: string) => { payTo?: Address; body?: string } | undefined
}

export async function startPaidApi(options: PaidApiOptions) {
  const network = `eip155:${options.asset.chainId}` as const
  let paidRequests = 0

  const server = createServer((req, res) => {
    void (async () => {
      const base = `http://${req.headers.host}`
      const url = `${base}${req.url}`
      const path = new URL(url).pathname
      const page = options.page?.(path, base)
      const payTo = page?.payTo ?? options.payTo
      const requirements = {
        scheme: 'exact',
        network,
        asset: options.asset.address,
        amount: options.price(path).toString(),
        payTo,
        maxTimeoutSeconds: options.maxTimeoutSeconds ?? 300,
        extra: { name: options.asset.name, version: options.asset.version },
      }

      const header = req.headers['payment-signature']
      if (typeof header !== 'string') {
        const required = { x402Version: 2, error: 'payment required', resource: { url }, accepts: [requirements] }
        res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(required as never) })
        return res.end(JSON.stringify({ error: 'payment required' }))
      }

      const payment = decodePaymentSignatureHeader(header)
      const { authorization, signature } = payment.payload as {
        signature: Hex
        authorization: { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex }
      }
      // A real server checks it is being paid what it asked, to itself.
      if (authorization.to.toLowerCase() !== payTo.toLowerCase() || authorization.value !== requirements.amount) {
        res.writeHead(402, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'payment does not match the price' }))
      }

      const transaction = await options.settle(
        {
          from: authorization.from,
          to: authorization.to,
          value: BigInt(authorization.value),
          validAfter: BigInt(authorization.validAfter),
          validBefore: BigInt(authorization.validBefore),
          nonce: authorization.nonce,
        },
        signature,
      )
      paidRequests += 1
      res.writeHead(200, {
        'content-type': 'application/json',
        'PAYMENT-RESPONSE': encodePaymentResponseHeader({ success: true, transaction, network, payer: authorization.from }),
      })
      res.end(page?.body ?? JSON.stringify({ data: 'the paid answer', paid: requirements.amount }))
    })().catch((e: unknown) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }))
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', resolve)
  })
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/data`,
    paidRequests: () => paidRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
