# Contributing

Thanks for looking. This is a small personal project, and the code is meant to stay small enough to read in an afternoon.

## Before you write code

- **A security problem** does not go in an issue or a pull request. See [SECURITY.md](SECURITY.md).
- **A bug or an idea**: open an issue first. A failing test is the most useful bug report.
- **A new dependency** needs a strong reason. The program that holds the key loads only Node and viem, and a test enforces that.

## Running it

You need Node 22 (22.18 or later, which runs TypeScript files directly; developed on 22.24) and pnpm through corepack. The fork tests also need Foundry's `anvil`.

```bash
corepack enable
pnpm install
pnpm typecheck
pnpm test         # no network
pnpm test:fork    # a local copy of Base Sepolia; needs anvil and network access
pnpm test:build   # builds dist/ and runs the command-line tests against it
pnpm audit
```

Developed and tested on macOS. Linux should work and is not yet tested. Windows is not supported: the signer relies on a Unix socket and file permissions.

## What a change needs

- A test that fails without it. For a security check, remove the check and confirm a test fails.
- Plain comments that say why, and what the limit of the approach is.
- No build step in development: imports name `.ts` files, and only TypeScript syntax that can be erased is used.
- No install scripts, and nothing published in the last 7 days (`pnpm-workspace.yaml`).

## What will not be merged

- Anything that lets the signer sign something other than a listed stablecoin payment.
- Anything that lets a program on the same machine approve a held payment.
- Telemetry.
