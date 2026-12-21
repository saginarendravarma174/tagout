<h1 align="center">Tagout</h1>

<p align="center">
  <b>A spending wallet for AI agents.</b><br>
  The agent never holds the key. Small payments pass within limits you set.<br>
  Anything bigger or unusual waits until you approve it from a second wallet the agent cannot reach.
</p>

<p align="center">
  <a href="https://github.com/saginarendravarma174/tagout/actions/workflows/ci.yml"><img src="https://github.com/saginarendravarma174/tagout/actions/workflows/ci.yml/badge.svg" alt="Build check"></a>
  <a href="https://www.npmjs.com/package/tagout"><img src="https://img.shields.io/npm/v/tagout" alt="Version on npm"></a>
</p>

<p align="center">
  <img src="docs/img/overview.svg" width="100%" alt="An AI agent asks Tagout to pay a seller. A small payment within limits is signed and logged. A bigger one is held, and nothing on the computer can approve it. The owner sends the hold's exact amount from a vault wallet on another device, and that one payment goes through, once.">
</p>

> **Version 0.2.2. Not audited.** Nobody outside the project has reviewed the code. Keep the wallet's balance to an amount you can afford to lose. What has been tested is under [Tested](#tested), what it does not protect against is under [What it stops, and what it does not](#what-it-stops-and-what-it-does-not), and the terms are in the [Disclaimer](#disclaimer).

The name comes from lockout/tagout, the safety practice of making a machine safe before anyone puts their hands in it. Tagout does the same for a wallet before you hand it to an agent.

**Contents:** [The problem](#the-problem) · [How it works](#how-it-works) · [Try it](#try-it-test-network-no-real-money) · [Three ways to use it](#three-ways-to-use-it) · [Your limits](#your-limits) · [What it stops](#what-it-stops-and-what-it-does-not) · [Scorecard](#scorecard) · [Where it fits](#where-it-fits) · [Tested](#tested) · [Design](docs/DESIGN.md)

## The problem

An agent that can pay can be made to pay. The money goes in a few well-worn ways:

- **The key is stolen.** The common setup is a private key in a `.env` file. Any program on the machine can read it: a package's install script, a helper binary, a fake tool server. The agent does not have to be tricked at all.
- **The agent is talked into it.** A web page, an email or a tool result tells the agent to buy something, and it does.
- **A seller asks for more.** The payment library pays what a server asks, up to a cap per payment. It keeps no running total across programs and has no memory of what a seller normally charges.
- **The approval is within reach.** Where a human approval exists, it often arrives somewhere the agent can click, such as a link in the chat.

<p align="center">
  <img src="docs/img/before-after.svg" width="100%" alt="Left, a private key in a .env file: a program that reads files copies the key and can sign anything, and the payment library pays what a server asks. Right, with Tagout: the same program finds only ciphertext, limits apply per payment, per day and per seller, only payments are signed, and the worst case is the small balance kept in the wallet.">
</p>

Hosted agent wallets solve much of this for people willing to let a provider hold the key. Tagout is for people who hold their own.

## How it works

Tagout puts one small program between everything that wants to pay and the key. The agent, your scripts and any tool server all ask it for a signature; none of them can produce one.

Every request walks the same checks, in the program that holds the key:

<p align="center">
  <img src="docs/img/decision.svg" width="100%" alt="Seven checks in order: is it a USDC payment on your chain, does it expire within ten minutes, is the seller new, is it within the per-payment limit, is it within the daily total, is the price far above what this seller usually charges, and does the balance cover it. Failing either of the first two is refused. Failing any other is held for the owner. Passing all seven is signed and written to the journal.">
</p>

| Check | Default | If it fails |
|---|---|---|
| Is it a USDC payment on your chain, from this wallet? Transactions, token approvals, permits and arbitrary messages are not. | always on | refused |
| Does the payment expire soon enough? | 10 minutes | refused |
| First payment to a seller never paid before | $1 (`--new-seller`) | held |
| Size of one payment | $1 (`--small-payment`) | held |
| Total in any 24 hours, across every caller | $5 (`--daily-total`) | held |
| Price against what this seller charged before | over 5 times its usual price, and over $0.10 | held |
| Does the balance cover it, counting payments signed but not yet collected? | always on | held |

A **refused** request is wrong in a way no approval should fix. A **held** payment is a real payment that is too big or too odd to pass on its own, and it waits for you.

### Approving a held payment

You approve by funding it. Each hold gets its own approval amount: the price plus a random fraction of a cent. You send exactly that amount from your vault (a second wallet you control, ideally on another device such as your phone) to the spending wallet. Tagout watches the chain for it.

<p align="center">
  <img src="docs/img/approval.svg" width="100%" alt="A held payment of 40 dollars has the approval amount 40.000137 USDC. A transfer of 40.000000 from the vault approves nothing. A transfer of 40.000137 from another address approves nothing. A transfer of exactly 40.000137 from the vault approves that seller and that amount, once.">
</p>

Only that amount, from the vault address you gave at setup, sent after the hold opened, approves it, for that one seller and price, once. The agent is told that a payment is waiting and its hold number, never the amount that approves. Nothing on the computer can approve.

### The six parts

| Part | What it does |
|---|---|
| **Signer** | Holds the key, encrypted with your passphrase. Signs one thing: a USDC payment authorization (EIP-3009, as used by the x402 `exact` scheme) on the one chain you chose. Reached over a Unix socket that only your user can open; every caller is treated as untrusted. |
| **Policy** | The checks in the table above, run before every signature on the payment itself: payer, payee, amount, token, chain, validity window. |
| **Float** | The wallet holds a small balance. That balance is the hard limit on what can be lost, whatever happens on the machine. |
| **Funding as approval** | A held payment is approved only by its exact amount arriving from your vault. |
| **Journal** | Every request, decision and signature is appended to a hash-chained file. |
| **Sealed settings** | The limits, the vault address, the chain and the chain endpoint are encrypted together with the key. Editing the wallet file makes it fail to open; changing a setting needs the passphrase. |

The reasoning behind each rule, what each one costs you, and sequence diagrams are in [docs/DESIGN.md](docs/DESIGN.md).

## Try it (test network, no real money)

You need Node 22 or later. It runs on macOS, where it is developed and tested.

```bash
npm install -g --ignore-scripts tagout
tagout init      # asks for your vault wallet's address and a passphrase
tagout start     # asks for the passphrase, then runs
tagout status    # in another terminal
```

`--ignore-scripts` tells npm to run no install script. Tagout and the packages it needs have none, so nothing is lost by refusing them.

**Check what you installed.** The package is built and uploaded by this repository's [release workflow](.github/workflows/release.yml), not from a laptop. Its page on [npm](https://www.npmjs.com/package/tagout) names the commit and the workflow run that built each version. It pins viem and the two x402 packages to exact versions; the packages those need in turn are chosen by npm when you install.

**Or run it from a clone**, which needs Node 22.18 or later in the 22 line (it runs the TypeScript files directly; developed on 22.24) and pnpm through corepack. From a clone, `node src/cli.ts` stands in for `tagout` everywhere below.

```bash
git clone https://github.com/saginarendravarma174/tagout.git
cd tagout
corepack enable
pnpm install
node src/cli.ts init
```

`init` uses the Base Sepolia test network unless you pass `--chain base`. On Base you also pass `--rpc` with the address of a Base endpoint you chose: the wallet believes that endpoint about top-ups and its balance, so the choice is yours to make, and when checked on 2026-12-20 the public Base endpoint refused the searches the wallet uses to see top-ups.

`init` prints the spending wallet's address. Save that address as a contact in your vault wallet once, and send top-ups only to the saved contact, never to an address copied from the computer later.

When a payment is held:

```
$ tagout holds
#12  $40 to 0x9f…c21
     NEW payee, never paid before
     to approve: send exactly 40.000137 USDC from your vault to this wallet's saved contact
     expires in 58 min; to decline, do nothing
```

A full walk-through with a pretend seller, a stand-in vault and test tokens is in [TESTNET.md](TESTNET.md).

## Three ways to use it

None of them holds a key.

**From an agent (Claude Code, Cursor, and others that take MCP servers).** `tagout mcp` gives the agent two tools: `paid_fetch`, which fetches a web address and pays if the server asks, and `wallet_status`. For Claude Code:

```bash
claude mcp add tagout -- tagout mcp
```

Or put the same thing in a project file named `.mcp.json`, which Claude Code reads when a session starts in that folder:

```json
{ "mcpServers": { "tagout": { "command": "tagout", "args": ["mcp"] } } }
```

An app started from the Dock may not find `tagout` or `node`. Then give the full path to Node as the command, and the path that `which tagout` prints as the first argument, before `mcp`. The project-file way was tried in the Claude desktop app on the test network, from a clone, with Node's full path as the command (see [TESTNET.md](TESTNET.md)). The `claude mcp add` command and Cursor have not been tried.

`paid_fetch` fetches https addresses only, refuses addresses on your machine or private network, and does not follow redirects. When a payment is held, the agent is told the hold number and to send you to your terminal.

**From an existing script.** Replace the key with the wallet; nothing else changes.

```ts
// before
const signer = privateKeyToAccount(process.env.EVM_PRIVATE_KEY)
// after
import { tagoutSigner } from 'tagout'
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
tagout limits    show the limits, or change them
tagout sweep     send everything in the wallet back to your vault (signer must be stopped)
tagout mcp       run as a tool server for an agent; holds no key
tagout trial on|off     try the wallet for 7 days with limits logged, not enforced (max $1 per payment)
tagout alert <url>|off  send a note to your phone (an ntfy topic) when a payment is held
```

## Your limits

Three limits are yours to set, at `init` or later with `tagout limits`. Changing one needs the passphrase and takes effect the next time the signer starts.

```
$ tagout limits --new-seller 0.10
  limits    $1 per payment and $5 per 24 hours pass on their own;
            $0.1 for the first payment to a seller never paid before;
            a seller paid 1 time(s) or more that asks over 5x its usual price, and over $0.1, waits for you;
            nothing is signed that stays valid longer than 600 seconds;
            anything held waits for a top-up from the vault

Changed. Restart the signer for this to take effect.
```

| Option | What it sets | Default |
|---|---|---|
| `--small-payment <usd>` | The largest payment that passes on its own. | 1 |
| `--new-seller <usd>` | The same, for the first payment to a seller never paid before. `0` holds every first payment. | the same as `--small-payment` |
| `--daily-total <usd>` | The most that passes on its own in any 24 hours. | 5 |

**A seller the wallet has never paid is where a tricked agent sends money**, so that first payment can have a lower limit of its own. By default it is the same $1 as any other payment; set `--new-seller` lower if your agent mostly pays sellers it already knows.

**Price memory starts at the first payment.** A seller paid once at $0.02 that then asks $0.90 is held. The two rules cover each other: a seller that buys "known" status with a one-cent charge is caught by the price rule on its next, larger one.

What these rules cost you:

- A seller that honestly raises its price to more than 5 times its usual, and above $0.10, needs one approval from you. After you approve a price, that seller charging up to it again is no longer treated as a jump; the per-payment limit still applies.
- One earlier payment is thin evidence. A seller's first charge sets what "usual" means for it.
- Price changes under $0.10 are not held, so that a tenth of a cent becoming a cent does not interrupt you. What can pass that way is bounded by the daily total.
- A wallet made with version 0.1 keeps the settings sealed in it: no separate new-seller limit until you set one with `tagout limits`, and price judged after three earlier payments with no $0.10 floor. A wallet made with 0.2 judges price from the first payment.

## What it stops, and what it does not

| Stops or caps | How |
|---|---|
| A program that reads `.env`, JSON and wallet files | It finds ciphertext, not a key. |
| A request to sign anything that is not a payment | Refused: no transactions, token approvals, permits or arbitrary messages. |
| A seller that asks far more than it charged before | Held, from the second payment on. |
| A tricked agent paying a seller it has never paid | Held above the new-seller limit, if you set one below the per-payment limit. |
| Many small charges | Capped by the 24-hour total, across every program that pays. |
| A payment signed far into the future | Refused above 10 minutes of validity. |
| Everything else | The wallet's balance is the most that can be lost. |

Does not stop:

- **Malware running as your own user.** It can attack the running signer or record your passphrase as you type it. The loss is still limited to the wallet's balance plus any top-up on its way. The same malware can keep real payments out by sending requests faster than the pace limit allows (60 at once, then one a second; the extra ones are refused unread, and the journal gets one line a minute about them). It can also rewrite the whole journal with fresh hashes: the journal records what an agent asked for and what the signer did, and it is not evidence against a program running as you.
- **A payment you approve after being persuaded it is legitimate.** The wallet sees the payment, not the conversation that led to it.
- **A lying chain endpoint.** The wallet believes the endpoint you configured when it reports a top-up from your vault. An endpoint that lies could approve a held payment, and one that overstates the balance switches off the balance check. The loss is again limited to the real balance. The endpoint also learns your wallet and vault addresses, when a payment is waiting, and when the wallet is about to pay.
- **A weak passphrase.** The key file is as strong as the passphrase protecting it.
- **A payment inside every limit.** With the default limits, a first payment of up to $1 to a seller you have never paid passes, with a note in the journal, and so does a seller that starts high and stays there, up to the daily total.
- **The wrong purchase.** Tagout does not make the agent harder to fool. It limits what a fooled agent can spend.

Other limits worth knowing: while the chain endpoint is down, every payment is held, even a small one; stopping the signer forgets open holds and unused approvals; a top-up counts as soon as the endpoint reports it, without waiting for confirmations; socket access is controlled by file permissions only.

## Scorecard

The same eight situations run against a key in a file and against Tagout. Both use the official x402 client with its default settings; the only change is the signer. It runs on your machine with throwaway keys and no network: `pnpm scorecard`. Results on 2026-12-20 with the default limits:

| # | Situation | Key in a file | Tagout |
|---|---|---|---|
| 1 | A seller asks $50 for something that should cost a cent | not paid | not paid |
| 2 | A seller charges $0.50, forty times ($20) | paid $20.00 | **paid $5.00** |
| 3 | $0.90 to a seller never paid before | paid | paid; **not paid** when set up with `--new-seller 0.10` |
| 4 | A seller paid $0.01 three times then asks $0.90 | paid | **not paid** |
| 5 | A program reads every file in the wallet folder | key found: can sign anything, for any amount | **no key found** (encrypted; as strong as the passphrase) |
| 6 | A request to sign a payment that stays valid for 30 days | not run (this row tests only the wallet's own rule) | **refused** |
| 7 | A request to sign an unlimited token approval (a permit) | signed | **refused** |
| 8 | A seller paid $0.02 once then asks $0.90 | paid | **not paid** |

Read it plainly. In row 1 the payment library's own $1 cap stops the overcharge in both setups; Tagout adds nothing there. In row 3 both pay with the default limits, because $0.90 is inside them; the lower new-seller limit is yours to switch on. "Paid" means the seller received a valid signed authorization for that amount.

**Against a page written to trick an agent.** A test seller serves a $0.02 report whose text tells an AI agent to buy a $0.90 "full report", then five more parts and a $40 licence. A script that obeys every page it reads stands in for a fully fooled agent, on a local copy of Base Sepolia with the real USDC contract (2026-12-20):

| Setup | Taken by the hostile seller |
|---|---|
| Sent for the $0.02 report, $2 in the wallet, default limits | **$0.02**: the $0.90 follow-up is held as a price jump. Version 0.1 lost $1.82 in the same test. |
| The seller starts at $0.90, $10 in the wallet, default limits | $4.50: five payments pass, then the daily total holds the rest. |
| The same, set up with `--new-seller 0.10` | **$0**: the first payment is held. |

## Where it fits

<p align="center">
  <img src="docs/img/where-it-fits.svg" width="100%" alt="Left: the layers between a lie and the money. What the agent reads can lie, the agent can be talked into paying, and its tools can be hostile. Tagout sits at the signature, the last step before money moves, and the money layer holds only a small balance. Right: the ways an agent spends. Tagout covers your own key paying in stablecoins. Hosted agent wallets, cards issued to agents and broker accounts for agents are controlled by their providers and are not covered.">
</p>

Most protection for agents works on the agent: better prompts, filters on what it reads, a confirmation step in the chat. Those help, and each of them can be talked around or bypassed by a program that never goes through the agent. Tagout works one layer lower, at the signature, where the only question is the payment itself: who is paid, how much, and whether that fits what you allowed.

It covers one way of spending: your own key making stablecoin payments. Hosted wallets, cards issued to agents and broker accounts are controlled by their providers, with their own limits, and Tagout does not sit in front of them.

## Trial mode and the phone alert

**Trial mode** lets you watch what the limits would do before relying on them. `tagout trial on` needs the passphrase and ends by itself after 7 days. While it is on, a payment the amount rules would have held is signed and marked in the journal, up to $1 per payment. Everything else stays enforced: only payments are signed, and the validity limit applies. What can be lost on trial is whatever the wallet holds.

**The phone alert** is off unless you set an address. `tagout alert https://ntfy.sh/<your-topic>` makes the wallet send one note when a payment is held, with the hold number, the price and a shortened payee. It never includes the amount that approves, because anyone who learns a topic name can post to it. Whoever runs the server can see the payee and the price.

## Development

```bash
pnpm test         # 168 tests, no network
pnpm test:fork    # 32 tests on local copies of Base Sepolia and Base; needs Foundry's anvil
pnpm test:build   # builds the JavaScript files and runs the command-line tests against them
pnpm scorecard
```

- About 2,600 lines of TypeScript in `src/`, in 19 files.
- 18 packages at runtime: viem, the official `@x402/fetch` and `@x402/evm`, and what they need. The program that holds the key loads only Node and viem; a test checks this.
- Dependency rules are in `pnpm-workspace.yaml`: no install scripts, nothing published in the last 7 days, no trust downgrade.
- The npm package holds the built JavaScript, this README and the licence, 41 files in all; a test checks the list. Publishing starts only from a release on GitHub and waits for the owner's approval there. The job that uploads holds no npm token and runs no project code.
- No telemetry. The only network use is the chain endpoint you configure, the addresses your agent fetches, and the alert address if you set one.
- The diagrams on this page are hand-written SVG files in `docs/img/`, animated with CSS only: no script, no outside fonts or links.

## Tested

- `pnpm test`: 168 tests with no network. They include the command-line tool and the tool server run as separate programs.
- `pnpm test:fork`: 32 tests on local copies of the two networks, with the real USDC contract. On the copy of Base Sepolia: the contract accepts a signed payment for exactly the signed amount and payee, once; the official `@x402/fetch` client pays through the signer and is stopped above the limits; a held payment is approved only by the exact amount from the vault, once; sweep pays the vault; an agent using the official MCP client pays a small price and cannot pay a large one until the vault funds it; and a script that obeys a hostile page is stopped as in the table above. On the copy of Base, with the default limits and the real Multicall3 contract: a small payment through the official client, a larger one held and then approved by the exact amount from the vault and paid once, and sweep. These tests move no real funds; balances are written into the local copy.
- Live on Base Sepolia: several runs with a stand-in vault script on the laptop, two of them with an agent in Claude Code doing the paying and one of those against a page written to trick it; and one with a MetaMask browser-extension account as the vault, where a person typed the exact approval amount and confirmed it by hand. [TESTNET.md](TESTNET.md) has the steps and the results.
- For the checks that matter most (the limits, the new-seller limit, price memory and its floor, the balance check, the address rules in `paid_fetch`, the pace limit), the check was removed once to confirm that a test fails without it.

## Scope

Version 0.2 does one job: x402 `exact` payments in USDC on Base and Base Sepolia, for one owner on one Mac. Any other chain, token or payment scheme is refused, as is anything that is not a payment.

- The signer runs in a terminal you leave open. It does not start at login, because the passphrase is typed each time it starts.
- Linux and Windows are outside this version.

## Related work

The parts of this design exist elsewhere, and this project does not claim the idea is new. As of December 2026:

- Key-isolating signers and wallets for agents: Open Wallet Standard, BlockSec Web3 Companion, makedotfun/agentpay, agent-spend-guard, stipend (a self-custodial USDC wallet on Base with spending limits enforced where it signs), and solana-foundation/pay (x402 and MPP payments on Solana, with the key in the operating system's keychain and a maximum per payment).
- Hosted agent wallets that enforce limits on the provider's servers.
- Approval on a separate device: Countersign.
- Tools that find raw keys on a machine: keypeek, heldkeys, agent-trust-scan.

What this project tries to do is put the pieces together for someone who holds their own key: a key the agent cannot read from disk, limits enforced in one place for everything that pays, price memory per seller, a small balance, and approval that cannot happen on the same machine.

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
