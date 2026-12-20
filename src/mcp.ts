import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

// A small Model Context Protocol server: the way agents such as Claude Code
// and Cursor are given tools. It speaks the protocol over standard input and
// output, one JSON message per line, and offers tools and nothing else.
//
// It is written by hand, in this one file, instead of using the official
// library. That library would add about ninety packages to a tool whose point
// is to be small enough to read. The official library is still used in the
// tests, as the client, to check that this server speaks the protocol.
// The cost: when the protocol changes, this file has to follow.

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MAX_LINE_BYTES = 1024 * 1024

export type ToolResult = { text: string; isError?: boolean }
export type Tool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run(args: Record<string, unknown>): Promise<ToolResult>
}

type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
class RpcError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function packageVersion(): string {
  try {
    return String(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version)
  } catch {
    return '0.0.0'
  }
}

async function handle(tools: Tool[], instructions: string, method: string, params: unknown): Promise<unknown> {
  if (method === 'initialize') {
    const asked = isObject(params) ? params.protocolVersion : undefined
    return {
      protocolVersion: typeof asked === 'string' && VERSIONS.includes(asked) ? asked : VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'tagout', version: packageVersion() },
      instructions,
    }
  }
  if (method === 'ping') return {}
  if (method === 'tools/list') {
    return { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }
  }
  if (method === 'tools/call') {
    const name = isObject(params) ? params.name : undefined
    const tool = tools.find((t) => t.name === name)
    if (!tool) throw new RpcError(-32602, `unknown tool: ${String(name)}`)
    const args = isObject(params) && isObject(params.arguments) ? params.arguments : {}
    // A tool that fails reports it as a result the agent can read, not as a
    // protocol error.
    const result = await tool.run(args).catch((e: unknown) => ({ text: e instanceof Error ? e.message : String(e), isError: true }))
    return { content: [{ type: 'text', text: result.text }], isError: result.isError === true }
  }
  throw new RpcError(-32601, `method not found: ${method}`)
}

// Serve until the input closes.
export function serveMcp(tools: Tool[], instructions: string, input: Readable, output: Writable): Promise<void> {
  const send = (message: Record<string, unknown>) => void output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')

  const onLine = (line: string) => {
    if (line.trim() === '') return
    let message: Message
    try {
      const parsed: unknown = JSON.parse(line)
      if (!isObject(parsed)) return send({ id: null, error: { code: -32600, message: 'invalid request' } })
      message = parsed
    } catch {
      return send({ id: null, error: { code: -32700, message: 'parse error' } })
    }
    const { id, method } = message
    if (typeof method !== 'string') return // an answer to something we never asked; ignore
    const isRequest = typeof id === 'string' || typeof id === 'number'
    if (!isRequest) return // a notification needs no reply

    handle(tools, instructions, method, message.params).then(
      (result) => send({ id, result }),
      (e: unknown) =>
        send({ id, error: e instanceof RpcError ? { code: e.code, message: e.message } : { code: -32603, message: 'internal error' } }),
    )
  }

  return new Promise((resolve) => {
    let buffered = ''
    input.setEncoding('utf8')
    input.on('data', (chunk: string) => {
      buffered += chunk
      if (Buffer.byteLength(buffered) > MAX_LINE_BYTES) {
        buffered = ''
        return send({ id: null, error: { code: -32600, message: 'message too large' } })
      }
      let end: number
      while ((end = buffered.indexOf('\n')) >= 0) {
        onLine(buffered.slice(0, end))
        buffered = buffered.slice(end + 1)
      }
    })
    input.on('end', resolve)
    input.on('close', resolve)
  })
}
