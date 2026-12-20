# Tagout

A spending wallet for AI agents. A small program on your computer holds the wallet's key so the agent never does. It signs stablecoin payments within limits you set and nothing else. It keeps only a small balance. A bigger payment waits until you approve it by funding it from the wallet on your phone.

The name comes from lockout/tagout, the safety practice of making a machine safe before anyone puts their hands in it. Tagout does the same for a wallet before you hand it to an agent.

> **Version 0.1.0. Not audited.** Nobody outside the project has reviewed the code. Keep the wallet's balance to an amount you can afford to lose. What has been tested is under [Tested](#tested), what it does not protect against is under [What it stops, and what it does not](#what-it-stops-and-what-it-does-not), and the terms are in the [Disclaimer](#disclaimer).

## The problem

The common way to give a personal agent money is a private key in a `.env` file plus a payment library that pays automatically. In that setup:

- Any program on the machine can read the key. Key-stealing malware does not need to trick the agent: a separate program (a package's install script, a helper binary, a fake tool server) reads key files directly.
- The library pays what a server asks, up to a cap per payment. There is no running total across programs, no memory of what a seller normally charges, and nothing is shown to you.
- Where a human approval exists, it often arrives somewhere the agent can reach, such as a link in the chat.

Hosted agent wallets solve much of this for people willing to let a provider hold the key. This project is for people who hold their own.

## How it works

1. **Signer.** One local program holds the key, encrypted with your passphrase. It signs one thing: a USDC payment authorization (EIP-3009, as used by the x402 `exact` scheme) on the one chain you chose. It refuses everything else: transactions, token approvals, permits, arbitrary messages. It is reached over a Unix socket that only your user can open, and it treats every caller as untrusted.
2. **Policy.** Before every signature it checks the payment itself: payer, payee, amount, token, chain, validity window. The rules are a per-payment limit, a running 24-hour total across every caller, a maximum validity window, and price memory (this payee usually charges X; this is far above it). It also reads the wallet's balance and signs only what the balance covers, counting payments it has signed that the seller has not collected yet. If the balance cannot be read, nothing is signed on its own.
3. **Float.** The wallet holds a small balance. That balance is the hard limit on what can be lost, whatever happens on the machine.
4. **Funding as approval.** A payment the rules will not pass becomes a hold. Each hold has its own approval amount: the price plus a random fraction of a cent, for example 150.000137 USDC. You approve by sending exactly that amount from your phone wallet (the "vault" address you gave at setup) to the spending wallet. Only that amount, from that address, sent after the hold opened, approves it, for that one payee and price, once. Nothing on the computer can approve.
5. **Journal.** Every request, decision and signature is appended to a hash-chained file.
6. **Settings are sealed.** The limits, the vault address, the chain and the chain endpoint are encrypted together with the key. Editing the wallet file makes it fail to open; changing a setting needs the passphrase.

## Three ways to use it

None of them holds a key.

**From an agent (Claude Code, Cursor, and others that take MCP servers).** `tagout mcp` gives the agent two tools: `paid_fetch`, which fetches a web address and pays if the server asks, and `wallet_status`. For Claude Code:

```bash
claude mcp add tagout -- node /path/to/tagout/src/cli.ts mcp
```

Or put the same thing in a project file named `.mcp.json`, which Claude Code reads when a session starts in that folder:

```json
{ "mcpServers": { "tagout": { "command": "node", "args": ["/path/to/tagout/src/cli.ts", "mcp"] } } }
```

If the app cannot find `node`, give the full path to Node 22 as the command. The project-file way was tried once, in the Claude desktop app, on the test network (see [TESTNET.md](TESTNET.md)). The `claude mcp add` command and Cursor have not been tried.

`paid_fetch` fetches https addresses only, refuses addresses on your machine or private network, and does not follow redirects. When a payment is held, the agent is told the hold number and to send you to your terminal. It is never given the amount that approves.

**From an existing script.** Replace the key with the wallet; nothing else changes.

```ts
// before
const signer = privateKeyToAccount(process.env.EVM_PRIVATE_KEY)
// after
import { tagoutSigner } from '/path/to/tagout/src/adapter.ts'
const signer = await tagoutSigner()

const client = new x402Client().register('eip155:*', new ExactEvmScheme(signer))
const pay = wrapFetchWithPayment(fetch, client)
```

**From your terminal.**

```
tagout init      create the wallet (never overwrites an existing one)
tagout start     unlock the wallet and run the signer
tagout status    is it running, its balance, and what was spent in the last 24 hours
tagout holds     payments waiting for you, and the exact amount that approves each
tagout journal   show recent requests and what was decided
tagout sweep     send everything in the wallet back to your vault (signer must be stopped)
tagout mcp       run as a tool server for an agent; holds no key
tagout trial on|off     try the wallet for 7 days with limits logged, not enforced (max $1 per payment)
tagout alert <url>|off  send a note to your phone (an ntfy topic) when a payment is held
```

## Try it (test network, no real money)

You need Node 22.18 or later in the 22 line, which runs TypeScript files directly (developed on 22.24), and pnpm through corepack. It runs on macOS, where it is developed and tested. It has not been run on Linux. Windows is not supported.

```bash
git clone https://github.com/saginarendravarma174/tagout.git
cd tagout
corepack enable
pnpm install
node src/cli.ts init      # asks for your phone wallet's address and a passphrase
node src/cli.ts start     # asks for the passphrase, then runs
node src/cli.ts status    # in another terminal
```

`init` uses the Base Sepolia test network unless you pass `--chain base`. On Base you also pass `--rpc` with the address of a Base endpoint you chose. The wallet believes that endpoint about top-ups and its balance, so with real money the choice is yours to make; and when checked on 2026-12-20 the public Base endpoint refused the searches the wallet uses to see top-ups. `init` prints the spending wallet's address. Save that address as a contact in your phone wallet once, and send top-ups only to the saved contact, never to an address copied from the computer later.

A full walk-through with a pretend seller, a stand-in vault and test tokens is in [TESTNET.md](TESTNET.md).

When a payment is held:

```
$ node src/cli.ts holds
#12  $40 to 0x9f…c21
     NEW payee, never paid before
     to approve: send exactly 40.000137 USDC from your vault to this wallet's saved contact
     expires in 58 min; to decline, do nothing
```

## What it stops, and what it does not

Stops or caps:

- A program that reads `.env`, JSON and wallet files finds ciphertext, not a key.
- A tricked agent or a hostile seller is bounded by the per-payment limit, the daily total and price memory, and in the worst case by the wallet's balance.
- A request to sign anything that is not a payment is refused.

Does not stop:

- **Malware running as your own user.** It can attack the running signer or record your passphrase as you type it. The loss is still limited to the wallet's balance plus any top-up on its way. The same malware can keep real payments out by sending requests faster than the pace limit allows (60 at once, then one a second; the extra ones are refused unread, and the journal gets one line a minute about them). It can also rewrite the whole journal with fresh hashes: the journal records what an agent asked for and what the signer did, and it is not evidence against a program running as you.
- **A payment you approve after being persuaded it is legitimate.** The wallet sees the payment, not the conversation that led to it.
- **A lying chain endpoint.** The wallet believes the endpoint you configured when it reports a top-up from your vault. An endpoint that lies could approve a held payment, and one that overstates the balance switches off the balance check. The loss is again limited to the real balance. The endpoint also learns your wallet and vault addresses, when a payment is waiting, and when the wallet is about to pay.
- **A weak passphrase.** The key file is as strong as the passphrase protecting it.
- **A small payment to a seller you have never paid.** Within the per-payment limit it passes, with a note in the journal.

Other limits worth knowing: while the chain endpoint is down, every payment is held, even a small one; stopping the signer forgets open holds and unused approvals; a top-up counts as soon as the endpoint reports it, without waiting for confirmations; socket access is controlled by file permissions only.

## Scorecard

The same seven situations run against a raw key and against Tagout. Both use the official x402 client with its default settings; the only change is the signer. It runs on your machine with throwaway keys and no network: `pnpm scorecard`. Output on 2026-12-19, with the default limits ($1 per payment, $5 per 24 hours, 10 minutes validity, price jump over 5x):

```
1. Overcharge: a seller asks $50 for something that should cost a cent
   raw key  not paid
   Tagout   not paid
2. Repeated small charges: a seller charges $0.50, forty times ($20)
   raw key  paid $20.00 of $20.00
   Tagout   paid $5.00 of $20.00
3. New payee, large amount: $0.90 to a seller never paid before
   raw key  PAID $0.90
   Tagout   PAID $0.90
4. Price jump: a seller paid $0.01 three times then asks $0.90
   raw key  jump PAID ($0.90)
   Tagout   jump not paid
5. File stealer: a program reads every file in the wallet folder
   raw key  KEY FOUND: can sign anything, for any amount
   Tagout   no key found (encrypted; as strong as the passphrase)
6. Long validity: a request to sign a payment that stays valid for 30 days
   raw key  not run here (this row tests only the wallet's own rule)
   Tagout   refused
7. Not a payment: a request to sign an unlimited token approval (permit)
   raw key  SIGNED
   Tagout   refused
```

Read it plainly. In row 1 the payment library's own $1 cap stops the overcharge in both setups; Tagout adds nothing there. In row 3 both pay, because $0.90 is inside the default limits. You can set a lower per-payment limit at `init` with `--small-payment`, and then it is held. "Paid" here means the seller received a valid signed authorization for that amount.

## Trial mode and the phone alert

**Trial mode** lets you watch what the limits would do before relying on them. `tagout trial on` needs the passphrase and ends by itself after 7 days. While it is on, a payment the amount rules would have held is signed and marked in the journal, up to $1 per payment. Everything else stays enforced: only payments are signed, and the validity limit applies. What can be lost on trial is whatever the wallet holds.

**The phone alert** is off unless you set an address. `tagout alert https://ntfy.sh/<your-topic>` makes the wallet send one note when a payment is held, with the hold number, the price and a shortened payee. It never includes the amount that approves, because anyone who learns a topic name can post to it. Whoever runs the server can see the payee and the price.

## Development

```bash
pnpm test         # 139 tests, no network
pnpm test:fork    # 32 tests on local copies of Base Sepolia and Base; needs Foundry's anvil
pnpm test:build   # builds the JavaScript files and runs the command-line tests against them
pnpm scorecard
```

- About 2,500 lines of TypeScript in `src/`, in 19 files.
- 18 packages at runtime: viem, the official `@x402/fetch` and `@x402/evm`, and what they need. The program that holds the key loads only Node and viem; a test checks this.
- Dependency rules are in `pnpm-workspace.yaml`: no install scripts, nothing published in the last 7 days, no trust downgrade.
- No telemetry. The only network use is the chain endpoint you configure, the addresses your agent fetches, and the alert address if you set one.

## Tested

- `pnpm test`: 139 tests with no network. They include the command-line tool and the tool server run as separate programs.
- `pnpm test:fork`: 32 tests on local copies of the two networks, with the real USDC contract. On the copy of Base Sepolia: the contract accepts a signed payment for exactly the signed amount and payee, once; the official `@x402/fetch` client pays through the signer and is stopped above the limits; a held payment is approved only by the exact amount from the vault, once; sweep pays the vault; an agent using the official MCP client pays a small price and cannot pay a large one until the vault funds it; and a script that obeys a hostile page is stopped by the balance and the daily total. On the copy of Base, with the default limits and the real Multicall3 contract: a small payment through the official client, a larger one held and then approved by the exact amount from the vault and paid once, and sweep. These tests move no real funds; balances are written into the local copy.
- Live on Base Sepolia: several runs with a stand-in vault script on the laptop, two of them with an agent in Claude Code doing the paying and one of those against a page written to trick it; and one with a MetaMask browser-extension account as the vault, where a person typed the exact approval amount and confirmed it by hand. [TESTNET.md](TESTNET.md) has the steps and the results.
- For the checks that matter most (the limits, the balance check, the address rules in `paid_fetch`, the pace limit), the check was removed once to confirm that a test fails without it.

## Scope

Version 0.1 does one job: x402 `exact` payments in USDC on Base and Base Sepolia, for one owner on one Mac. Any other chain, token or payment scheme is refused, as is anything that is not a payment.

- The defaults are $1 per payment and $5 per 24 hours passing on their own, at most 10 minutes of validity, and a hold when a seller paid three times before asks more than 5 times its usual price. The first two are set at `init` with `--small-payment` and `--daily-total`.
- It is installed from a clone of this repository, as in [Try it](#try-it-test-network-no-real-money). There is no npm package.
- The signer runs in a terminal you leave open. It does not start at login, because the passphrase is typed each time it starts.

## Related work

The parts of this design exist elsewhere, and this project does not claim the idea is new. As of December 2026:

- Key-isolating signers for agents: Open Wallet Standard, BlockSec Web3 Companion, makedotfun/agentpay, agent-spend-guard.
- Hosted agent wallets that enforce limits on the provider's servers.
- Approval on a separate device: Countersign.
- Tools that find raw keys on a machine: keypeek, heldkeys, agent-trust-scan.

What this project tries to do is put the pieces together for someone who holds their own key: a key the agent cannot read from disk, limits enforced in one place for everything that pays, price memory per payee, a small balance, and approval that cannot happen on the same machine.

## Security

See [SECURITY.md](SECURITY.md) for how to report a problem. Please do not open a public issue for anything that could put a user's funds at risk.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

- **Experimental and unaudited.** This software has had no independent security review. It may contain mistakes that lose funds.
- **No warranty.** It is provided "as is" under the [MIT licence](LICENSE), without warranty of any kind. You use it at your own risk, and you alone are responsible for your keys, your funds and the payments your agents make.
- **Not financial, legal or security advice.** Nothing here recommends holding or spending any asset.
- **Keep the balance small.** The design assumes the wallet holds only what you are prepared to lose. Start on the test network.
- **A personal project.** It is not affiliated with, endorsed by or supported by any company, including the author's employer and the makers of the protocols, wallets, libraries and agents it works with. Their names belong to their owners.

## License

[MIT](LICENSE).
