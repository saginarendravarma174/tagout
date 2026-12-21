// Text that someone else chose, made safe to keep and to show.
//
// A caller's request, a seller's answer and a file on disk can all carry
// control characters. Printed to a terminal, those can clear the screen, move
// the cursor and draw lines that look like the wallet's own; given to an
// agent, a line break can start what looks like a new message. So such text
// is cut to a length and everything outside plain printable ASCII becomes "?".
// Addresses, amounts and the wallet's own messages are all plain ASCII, so
// nothing real is lost.
export function plain(text: unknown, max = 120): string {
  const s = String(text)
  const cut = s.length > max ? `${s.slice(0, max)}...` : s
  return cut.replace(/[^\x20-\x7e]/g, '?')
}
