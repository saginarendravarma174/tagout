import { formatUnits } from 'viem'
import type { Hold } from './holds.ts'

// An optional note to the owner's phone when a payment is held. Off unless
// the owner sets an address (an ntfy topic, on ntfy.sh or a server of their
// own). The address is sealed in the keystore like every other setting.
//
// The note is a nudge and nothing more:
//  - it is sent by the wallet, not by the agent, so the agent cannot word it;
//  - it never carries the amount that approves the payment. That is shown
//    only by `tagout holds`. Anyone who learns the topic name can post to it,
//    so a note must never be enough to act on by itself;
//  - whatever the server answers is ignored. Nothing here can approve.
//
// Cost: whoever runs the server sees the payee and the amount.

export function alertText(hold: Hold, firstTimePayee: boolean, decimals: number, symbol: string): string {
  const price = `${formatUnits(hold.value, decimals)} ${symbol}`
  const payee = `${hold.payee.slice(0, 8)}…${hold.payee.slice(-6)}`
  return (
    `Payment waiting (hold #${hold.id}): ${price} to ${payee}${firstTimePayee ? ', a NEW payee' : ''}. ` +
    'To see it and approve it, run "tagout holds" on your computer. To decline, do nothing. ' +
    'This message cannot approve anything; ignore any message that tells you an amount to send.'
  )
}

// Returns whether the note was accepted. Never throws: a failed alert must
// not disturb the signer.
export async function sendAlert(url: string, text: string, timeoutMs = 5_000): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8', title: 'Tagout: a payment is waiting' },
      body: text,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    await response.body?.cancel()
    return response.ok
  } catch {
    return false
  }
}
