import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { decodeFunctionData, encodeFunctionResult, multicall3Abi, numberToHex, type Hex } from 'viem'
import { USDC } from './helpers.ts'

// A stand-in chain endpoint for tests that start the real signer but have no
// chain. It answers the three questions the signer asks: which chain this is,
// the wallet's token balance, and whether a signed payment was collected
// (always "no" here). Nothing leaves this machine.

const BALANCE_OF = '0x70a08231'
const AUTHORIZATION_STATE = '0xe94a0102'
const word = (n: bigint): Hex => numberToHex(n, { size: 32 })

export async function startFakeChain(balance: bigint) {
  const one = (data: Hex): Hex => {
    if (data.startsWith(BALANCE_OF)) return word(balance)
    if (data.startsWith(AUTHORIZATION_STATE)) return word(0n)
    throw new Error('the fake chain does not know this call')
  }
  const answer = (method: string, params: unknown[]): unknown => {
    if (method === 'eth_chainId') return numberToHex(USDC.chainId)
    if (method === 'eth_blockNumber') return '0x1'
    if (method === 'eth_getLogs') return []
    if (method === 'eth_call') {
      const { data } = params[0] as { data: Hex }
      if (data.startsWith(BALANCE_OF)) return one(data)
      const { args } = decodeFunctionData({ abi: multicall3Abi, data }) // the bundled read
      const calls = args![0] as unknown as readonly { callData: Hex }[]
      return encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: calls.map((c) => ({ success: true, returnData: one(c.callData) })),
      })
    }
    throw new Error(`the fake chain does not answer ${method}`)
  }

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] }
      res.writeHead(200, { 'content-type': 'application/json' })
      try {
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: answer(method, params) }))
      } catch (e) {
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: (e as Error).message } }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
