# Tagout: design

This page explains why Tagout is built the way it is: what it protects, each rule and what that rule costs you, and what it trusts. The [README](../README.md) is the short version.

## What it is for

A person gives an agent a stablecoin wallet so it can pay for things: a paid API, a report, a tool call. The risk is not one thing. Money leaves in several different ways, and they need different defences:

| How the money goes | Does it involve the agent? | What answers it here |
|---|---|---|
| A program reads the key from a file | No | The key is encrypted at rest and only the signer can use it |
| Something the agent read tells it to pay | Yes | Limits per payment, per day and per seller; a hold for anything bigger |
| A seller asks more than it should | Partly | Price memory per seller |
| The agent repeats or loops | Yes | The 24-hour total and the balance check |
| A request to sign something that is not a payment (a token approval, a permit) | Either | Refused; the signer signs payments only |
| An approval the agent can reach | Yes | Approval happens only by funding from another wallet |
| Everything that gets past the above | Either | The wallet holds a small balance |

Two decisions follow from that table.

**Enforce at the signature, not in the agent.** An instruction in a prompt, a filter on what the agent reads or a confirmation in the chat all sit where the agent, or a program beside it, can go around them. The signature is the one step every payment must pass, so the rules live in the program that signs and nowhere else. That also makes Tagout independent of the agent: a script, Claude Code, Cursor and a tool server all get the same treatment.

**Assume the rules will sometimes be wrong.** No rule can tell a good $0.90 payment from a bad one. So the last line is not a rule: it is the size of the balance. Whatever happens on the machine, the loss is bounded by what you put in the spending wallet.

## The pieces

```mermaid
flowchart LR
  subgraph callers [Anything that pays]
    A[Agent through the tool server]
    S[Your script through the adapter]
  end
  subgraph signer [Signer process]
    P[Parse: is it a payment?]
    R[Rules]
    B[Balance check]
    K[(Encrypted key and settings)]
    J[(Journal)]
  end
  V[Your vault wallet, on another device]
  C[(Chain endpoint)]
  A -- Unix socket --> P
  S -- Unix socket --> P
  P --> R --> B --> K
  R --> J
  B -. reads balance .-> C
  V -. exact top-up .-> C
  C -. watched for the top-up .-> R
```

| File | Job |
|---|---|
| `src/eip3009.ts` | Reads a signing request as a USDC payment authorization, or refuses it |
| `src/policy.ts` | `decide()`: sign, hold or refuse. A pure function of the payment, the limits and the history |
| `src/signer.ts` | Ties parsing, the rules, the balance check, holds and the journal together; the only place a payment is signed |
| `src/funds.ts` | Reads the balance and which signed payments have been collected, in one call |
| `src/holds.ts`, `src/watcher.ts` | Open holds and their approval amounts; watching the chain for the matching top-up |
| `src/keystore.ts`, `src/settings.ts` | The key and the settings, sealed together with your passphrase (scrypt, AES-256-GCM) |
| `src/journal.ts` | The append-only, hash-chained record |
| `src/service.ts`, `src/client.ts` | The Unix socket, and the caller's side of it |
| `src/adapter.ts`, `src/mcp.ts`, `src/tools.ts`, `src/safe-fetch.ts` | The ways in: a drop-in signer object for scripts, and a tool server for agents |

The signer process loads only Node and viem. The payment library is loaded on the caller's side and never by the program that holds the key; a test checks both.

## The life of a request

A payment inside every limit:

```mermaid
sequenceDiagram
  participant Agent
  participant Tagout as Tagout signer
  participant Chain as Chain endpoint
  participant Seller
  Agent->>Seller: GET /report
  Seller-->>Agent: 402, pay $0.02 in USDC
  Agent->>Tagout: sign this payment
  Tagout->>Tagout: a payment? within the rules?
  Tagout->>Chain: balance, and what is still uncollected
  Chain-->>Tagout: covered
  Tagout->>Tagout: write to the journal, then sign
  Tagout-->>Agent: signed
  Agent->>Seller: GET /report with the payment
  Seller-->>Agent: the report
```

A payment the rules will not pass on their own:

```mermaid
sequenceDiagram
  participant Agent
  participant Tagout as Tagout signer
  participant You
  participant Vault as Your vault
  participant Chain as Chain endpoint
  Agent->>Tagout: sign $40 to a new seller
  Tagout->>Tagout: above the per-payment limit, opens hold 12
  Tagout-->>Agent: held, number 12, with no reason and no amount
  Agent-->>You: a payment is waiting, check your terminal
  You->>Tagout: tagout holds
  Tagout-->>You: hold 12, $40, new seller, approve with 40.000137
  You->>Vault: send exactly 40.000137 USDC to the saved contact
  Vault->>Chain: transfer
  Tagout->>Chain: any transfer from the vault since the hold opened?
  Chain-->>Tagout: 40.000137 from the vault
  Tagout->>Tagout: hold 12 approved for this seller, $40, once
  Agent->>Tagout: sign $40 to that seller
  Tagout-->>Agent: signed
```

A caller is told one of three words: signed, held or refused. The reason goes to the journal, not to the caller, so a hostile caller learns nothing about where the limits are from the answers.

## The rules

All amounts are in USDC. "Held" means the payment waits for you; "refused" means no approval can fix it.

| Rule | Default | Result | Why | What it costs you |
|---|---|---|---|---|
| Only a payment | always | refused | A token approval or permit hands over the whole balance, now and later | Nothing else can use this wallet |
| Payer is this wallet, payee is not | always | refused | A request built for another wallet, or to itself, is not a payment | None |
| Validity window | 10 minutes | refused | A signed payment is collectable until it expires; a long one is a cheque left lying around | A seller that needs longer cannot be paid |
| Per-payment limit | $1 | held | The size above which you want to look | Bigger purchases need an approval |
| New-seller limit | $1 (the same) | held | The first payment to an unknown address is where a tricked agent sends money | Set lower, every new seller above it needs an approval |
| 24-hour total | $5 | held | Caps many small charges, across every program that pays | A busy day needs an approval |
| Price jump | over 5 times the seller's usual price, and over $0.10 | held | A seller that charged cents and now asks dollars | A real price rise needs one approval |
| Balance covers it | always | held | The wallet should not sign what it cannot pay | One chain read before each payment; nothing passes on its own while the endpoint is down |
| Pace | 60 at once, then 1 a second | refused unread | A flood should not fill the journal or the processor | A flood also keeps real payments out while it lasts |

### New sellers and price memory

These two rules exist because of one test. A page that costs $0.02 tells the agent to buy a $0.90 "full report", then more. With the first version's rules (price judged only after three payments, no rule for a new seller) an agent that obeyed lost $1.82 of a $2 balance. The seller was new, and every charge was under $1.

- **Price memory starts at the first payment.** "Usual" is the median of what the wallet has paid that seller. After one payment of $0.02, a request for $0.90 is 45 times the usual price and is held. In the same test the loss is now $0.02.
- **A floor of $0.10.** A jump is held only if the new price is also above the floor. Without it, a seller moving from a tenth of a cent to a cent would interrupt you for nothing. What can pass under the floor is bounded by the 24-hour total.
- **A price you approved is not a jump.** When you fund a hold for $0.90 to a seller, later payments to that seller of $0.90 or less are not held as a jump. Without this, the payment after an approved one would be held again for the same price. The per-payment limit and the daily total still apply.
- **A new-seller limit you can lower.** A seller that starts high and stays there never jumps, so price memory cannot help: with the default limits such a seller took $4.50 of a $10 balance in the test before the daily total held it. `--new-seller 0.10` holds its first payment, and the same test loses nothing. The default stays at the per-payment limit, because an agent that buys from many new sellers would otherwise ask you about every one.
- **The two cover each other.** To get past the new-seller limit a seller must first be paid something small. That small payment is then the baseline the price rule judges the next one against.

What they do not do: one earlier payment is thin evidence, and the seller's own first charge sets the baseline. A seller that starts at $0.90 looks normal at $0.90.

### Trial mode

For seven days, a payment the amount rules would hold is signed and marked in the journal, up to $1. Refusals stay enforced, and so does the validity limit. The $1 ceiling equals the payment library's own default cap, so a wallet on trial is never looser than a bare key with that library.

## Funding as approval

Most approval steps reach you where the agent also is: a button in the chat, a link, a code by email. Whatever can click for you can approve for you.

Here the approval is a transfer from a wallet the computer does not control. The amount carries the decision: each hold has its own approval amount, the price plus a random fraction of a cent, so a transfer of exactly `40.000137` can only mean "yes to hold #12".

A top-up approves a hold only when all of these are true:

1. It comes from the vault address sealed in the wallet at setup.
2. It is exactly the hold's approval amount.
3. It is in a block after the signer first saw the hold.
4. The hold is still open (an hour at most), and has not been approved already.

The approval covers that seller and that price once, for 15 minutes. Up to five holds can wait at once. Holds and approvals live in memory only: stopping the signer forgets them, and the journal is never read back as authority.

The agent is told the hold number and nothing else. The amount that approves appears only in `tagout holds`, in your terminal. The optional phone alert leaves it out too, because anyone who learns the alert's topic name can post to it.

To decline, do nothing.

## The balance check

Before signing a payment that passed the rules, the signer reads the wallet's balance and which of its earlier signed payments have been collected, in one call through the Multicall3 contract. It signs only if the balance, less what is signed and not yet collected, covers the new payment. If the read fails or takes more than 3 seconds, the payment is held. So is any payment while 40 signed payments are uncollected at once.

A payment you funded from the vault skips the read: its money has just arrived.

## What is sealed, and what is written down

The key, the chain, the vault address, the limits, the chain endpoint and the alert address are encrypted together under your passphrase. A program that edits the wallet file to raise a limit or swap the vault address makes it fail to open. Changing a setting means opening and re-sealing it, which needs the passphrase.

The journal records every request, decision and signature, with payee, amount, nonce and expiry, each entry chained to the one before by its hash. Because the signer is the only thing that signs, it is a complete record of the authority handed out. It is not evidence against a program running as you, which could rewrite the whole file with fresh hashes.

## What it trusts

| Trusted | For what | If it is wrong |
|---|---|---|
| Your passphrase | Everything in the wallet file | A weak one makes the file as weak |
| The chain endpoint you chose | Reporting top-ups and the balance | It could approve a hold or switch off the balance check; the loss is still bounded by the real balance. It also learns your addresses and when the wallet is about to pay |
| File permissions on the socket | Who may ask for a signature | Any program running as your user may ask; every request still passes the rules |
| Your own judgement | Which holds to fund | A payment you fund after being persuaded is a payment you approved |

Not trusted: every caller, including the agent and the tool server; the wallet file's contents until they decrypt; the journal as a source of authority; anything a seller sends.

## Choices and their costs

- **A Unix socket, not a network port.** Nothing off the machine can reach the signer. The cost is that it works on one machine only.
- **Hold, do not refuse, when the balance cannot be read.** A payment is never lost to a slow endpoint; it waits. The cost is that nothing passes on its own while the endpoint is down.
- **Exact amounts, not confirmations.** No app to install and nothing for the laptop to imitate. The cost is typing a six-decimal amount.
- **No waiting for confirmations.** A top-up counts when the endpoint reports it. Faster; the endpoint is already trusted.
- **The tool server speaks the protocol by hand.** About 120 lines instead of a library that would add 92 packages to something that sits next to a wallet. The official library is used as the client in tests.
- **`paid_fetch` fetches https only, never this machine or a private network, and follows no redirects.** An agent cannot be steered into paying, or probing, something on your own network.
- **Sweep is a separate command with the signer stopped.** It is the only place a transaction is signed, and it can only send to the vault.
