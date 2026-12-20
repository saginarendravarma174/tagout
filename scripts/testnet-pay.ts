import { parseArgs } from 'node:util'
import { walletTools } from '../src/tools.ts'

// Ask the wallet to pay for one page, exactly the way an agent would: this
// calls the same `paid_fetch` tool that `tagout mcp` gives an agent, and
// prints what the agent would be told. It holds no key.
//
//   node scripts/testnet-pay.ts http://127.0.0.1:4021/cheap
//   --dir <folder>   the wallet's folder (default: TAGOUT_DIR, or ~/.tagout)
//
// Local addresses are allowed here because the test seller runs on this machine.

const { values, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' } } })
const url = positionals[0]
if (!url) {
  console.error('usage: node scripts/testnet-pay.ts <address>')
  process.exit(1)
}
const paidFetch = walletTools({ dir: values.dir, allowLocal: true }).find((t) => t.name === 'paid_fetch')!
const result = await paidFetch.run({ url })
console.log(result.text)
process.exit(result.isError ? 1 : 0)
