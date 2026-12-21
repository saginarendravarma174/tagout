# Security policy

Tagout is a security tool that handles a wallet key, so reports of problems are welcome and taken seriously.

## Status

This is version 0.2.2. The code has not been audited or reviewed by anyone outside the project. Keep the wallet's balance to an amount you can afford to lose.

## Reporting a problem

Please report privately first, using the "Report a vulnerability" button on the repository's Security tab (GitHub private vulnerability reporting). Do not open a public issue for something that could put a user's funds at risk.

Useful to include: what you did, what you expected, what happened, and the commit or npm version you tested. A failing test is the best report.

This is a personal project maintained in spare time. Expect a first answer within a week.

## What counts

- Getting a signature for anything that is not a listed stablecoin payment.
- Getting a payment signed above the limits without a top-up from the vault.
- Approving a held payment by any means other than the exact amount from the vault address.
- Recovering the key or changing a sealed setting without the passphrase.
- Making `sweep` pay anyone but the vault.
- Making the agent tool server (`tagout mcp`) reach an address on the user's machine or private network without `--allow-local`.
- Any way a reply, alert or journal entry gives an agent the means to approve.
- A package on npm under the name `tagout` that was not built by this repository's release workflow, or that holds files other than the built program, the README and the licence.

## Known limits, already documented

These are described in the README's threat model and are not new findings, though better defences are welcome:

- Malware running as the same user as the signer.
- A chain endpoint that lies about top-ups or about the wallet's balance.
- A same-user program flooding or rewriting the journal.
- A weak passphrase.
- An owner who approves a payment after being persuaded.

## Problems in other projects

If what you found is in a dependency or in a payment protocol library rather than in this code, please report it to that project through its own security process.
