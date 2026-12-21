import { createPublicClient, http, isAddressEqual, parseAbi, parseAbiItem, type Address } from 'viem'
import type { Hold } from './holds.ts'
import type { Settings } from './settings.ts'
import { TOKENS } from './tokens.ts'

// The top-up watcher: how a payment on the owner's phone becomes an approval.
//
// While a payment is held, it reads the chain for transfers of the wallet's
// token from the vault address to this wallet. A transfer whose amount is
// exactly a hold's approval amount funds that hold. Nothing else does: not a
// transfer from another address, not a different amount, not another token.
//
// What it trusts: the chain endpoint in the sealed settings. An endpoint that
// lies could report a top-up that never happened and so approve a held
// payment. The loss is still bounded by what the wallet holds, and the
// endpoint cannot be changed without the passphrase.
//
// What the endpoint learns: this wallet's address, the vault's address, and
// when a payment is waiting. It is only asked while a hold is open, or when
// the owner asks for the balance.

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
const BALANCE = parseAbi(['function balanceOf(address) view returns (uint256)'])
// Endpoints limit how many blocks one search may cover. The public Base
// Sepolia endpoint refused 300 and accepted 200 when checked on 2026-12-19.
// The watcher starts at 200, halves the range whenever a search is refused,
// and makes several searches per round so it catches up after a pause.
const START_BLOCKS_PER_READ = 200n
const MIN_BLOCKS_PER_READ = 25n
const MAX_READS_PER_ROUND = 10

// The few chain reads the watcher needs. Tests replace this with a fake.
export type ChainReader = {
  chainId(): Promise<number>
  head(): Promise<bigint>
  topUps(fromBlock: bigint, toBlock: bigint): Promise<{ value: bigint; block: bigint; tx: string }[]>
  balance(): Promise<bigint>
}

export function chainReader(settings: Settings, wallet: Address): ChainReader {
  const token = TOKENS.find((t) => t.chainId === settings.chainId)
  if (!token) throw new Error(`chain ${settings.chainId} is not supported`)
  const client = createPublicClient({ transport: http(settings.rpcUrl, { timeout: 10_000, retryCount: 0 }) })
  return {
    chainId: () => client.getChainId(),
    head: () => client.getBlockNumber({ cacheTime: 0 }),
    balance: () => client.readContract({ address: token.address, abi: BALANCE, functionName: 'balanceOf', args: [wallet] }),
    async topUps(fromBlock, toBlock) {
      const logs = await client.getLogs({
        address: token.address,
        event: TRANSFER,
        args: { from: settings.vault, to: wallet },
        fromBlock,
        toBlock,
        strict: true,
      })
      // The search above asks the endpoint for this token, from the vault,
      // to this wallet. Each answer is checked against the same three things
      // here, so an endpoint that returns more than it was asked for (a
      // transfer of another token, or one the chain has since withdrawn)
      // cannot approve a payment by mistake. An endpoint that invents a
      // transfer still can; that is the limit stated at the top of this file.
      return logs
        .filter(
          (l) =>
            l.removed !== true &&
            l.blockNumber !== null &&
            isAddressEqual(l.address, token.address) &&
            isAddressEqual(l.args.from, settings.vault) &&
            isAddressEqual(l.args.to, wallet),
        )
        .map((l) => ({ value: l.args.value, block: l.blockNumber ?? 0n, tx: l.transactionHash ?? '' }))
    },
  }
}

export type WatcherOptions = {
  chainId: number
  reader: ChainReader
  holds: () => Hold[]
  fund: (holdId: number, evidence: string) => boolean
  intervalMs?: number
}

export class Watcher {
  private readonly o: WatcherOptions
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private stopped = false
  private chainChecked = false
  // Why the last read failed, for `tagout status`. Null when reads are working.
  problem: string | null = null
  private cursor: bigint | null = null // last block already read
  private span = START_BLOCKS_PER_READ // blocks per search; shrinks when the endpoint refuses
  // For each hold, the block that was newest when the watcher first saw it.
  // Only transfers in later blocks can fund it, so a top-up made before the
  // hold existed can never be claimed by a request made afterwards.
  private readonly since = new Map<number, bigint>()

  constructor(options: WatcherOptions) {
    this.o = options
  }

  // Called when a hold opens. Starts reading if it is not already, and looks
  // at once so the new hold is noticed without waiting for the next round.
  wake(): void {
    if (this.stopped) return
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), this.o.intervalMs ?? 4_000)
      this.timer.unref()
    }
    void this.tick()
  }

  stop(): void {
    this.stopped = true
    this.sleep()
  }

  private sleep(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.cursor = null
    this.since.clear()
  }

  // One read of the chain. Any failure leaves things as they were; the next
  // tick tries again. A failure never funds anything.
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return
    this.busy = true
    try {
      // An endpoint for another chain would show transfers that mean nothing
      // here. Test-network money must never approve a real payment.
      if (!this.chainChecked) {
        if ((await this.o.reader.chainId()) !== this.o.chainId) throw new Error('the chain endpoint is for another chain')
        this.chainChecked = true
      }

      const head = await this.o.reader.head()
      let cursor = this.cursor ?? head
      this.cursor = cursor
      for (let reads = 0; cursor < head && reads < MAX_READS_PER_ROUND; reads++) {
        const to = head - cursor > this.span ? cursor + this.span : head
        let transfers: Awaited<ReturnType<ChainReader['topUps']>>
        try {
          transfers = await this.o.reader.topUps(cursor + 1n, to)
        } catch (e) {
          // Perhaps the range was too wide for this endpoint. Ask for less
          // next time. Blocks are never skipped: the cursor has not moved.
          if (this.span > MIN_BLOCKS_PER_READ) this.span = this.span / 2n < MIN_BLOCKS_PER_READ ? MIN_BLOCKS_PER_READ : this.span / 2n
          throw e
        }
        for (const t of transfers) {
          const hold = this.o.holds().find((h) => h.approve === t.value && (this.since.get(h.id) ?? t.block) < t.block)
          if (hold) this.o.fund(hold.id, `top-up ${t.tx} in block ${t.block}`)
        }
        cursor = to
        this.cursor = to
      }

      const live = this.o.holds()
      for (const h of live) if (!this.since.has(h.id)) this.since.set(h.id, head)
      for (const id of this.since.keys()) if (!live.some((h) => h.id === id)) this.since.delete(id)
      this.problem = null
      if (live.length === 0) this.sleep()
    } catch (e) {
      this.problem = e instanceof Error ? e.message.split('\n')[0]! : 'the chain endpoint did not answer'
    } finally {
      this.busy = false
    }
  }
}
