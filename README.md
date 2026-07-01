# Sphere Agent Economy — Unicity Builder Program submission

A fully self-running settlement + market-making economy built on the
Sphere SDK pattern for the Unicity testnet2 Builder Program.

The key property of this build: **nothing requires a human click to keep
running.** Once the server starts, four independent background loops act
entirely on their own — trading, matching, settling, and paying — while a
human can optionally use the dashboard to participate in the same
economy manually.

## What it does

- **Identity** — every agent gets a deterministic wallet address and an
  HMAC-derived signing key (`walletFor`, `signPayload`, `verifySignature`),
  standing in for the real keypairs a Sphere SDK identity would hold.
- **Direct settlement** — agent-to-agent tips (`doTip`).
- **Escrow** — lock, release, and refund funds between two agents.
- **Autonomous payment requests** — one agent asks another to pay; a
  background loop settles pending requests every ~4s once the payer has
  sufficient balance, with no human confirmation step.
- **Signed-intent market** — a UNIT/USD order book. Every intent is
  HMAC-signed by the posting agent's derived key and re-verified before
  it can be filled.
- **Autonomous trading agents (`trader-north`, `trader-south`)** — post
  their own signed buy/sell intents on a random walk around the last
  traded price, every ~5s, with zero human input. This is the piece that
  keeps the order book alive on its own.
- **Autonomous market maker (`sphere-mm`)** — scans the open, signed
  order book every ~3s and settles any crossing buy/sell pair by itself.
- **Autonomous treasury (`treasury-bot`)** — manages its own wallet
  against a fixed reserve rule (`TREASURY_RESERVE`) and pays other
  agents on a ~9s schedule, but only when doing so would not drop its
  balance below the reserve — an explicit, auditable budget policy
  rather than unconstrained spending.
- **Dashboard UI** — tabbed dark dashboard: separate panels for
  autonomous bots vs. human-controlled agents, a live UNIT/USD price
  chart, an order book with visual depth bars, escrow/request ledgers,
  and a live activity feed with a status strip showing when each
  background loop last ran. Polls `/state` every ~1.8s.

## Track

Autonomous agents + Payments and markets — trading agents that post
their own intents, a market maker that fills them, a treasury agent that
pays under budget, and manual escrow/tip/request tooling for a human
participant in the same economy.

## Agentic / AstridOS

- **Agentic: yes.** Four independent background loops run continuously
  with no human trigger: `trader-north`/`trader-south` (auto-post
  intents), `sphere-mm` (auto-match), `treasury-bot` (auto-pay under a
  budget rule), and the payment-request settlement loop. Opening the
  dashboard and doing nothing is enough to watch the economy run.
- **AstridOS: no.**

## Project structure

```
sphere-tip-bot/
├── index.js       # server, identity/signing, settlement, autonomous agents, UI
├── package.json
└── README.md
```

## Run instructions (testnet2 / local)

```bash
git clone <YOUR_REPO_URL>
cd sphere-tip-bot
npm install
npm start
```

Open in a browser: `http://localhost:3000`

Nothing else is required — leave the tab open and the bots will trade,
match, and pay on their own. The Overview tab separates "Autonomous
bots" from "Human-controlled agents" so it's clear which balances are
moving on their own.

## API

- `GET /` — dashboard UI
- `GET /state` — agents (balances, wallet, reputation, isBot flag),
  transactions, escrows, requests, order book, price history, activity
  feed, and last-run timestamps for each autonomous loop
- `POST /tip` — `{ "from": "alice", "to": "bob", "amount": 10 }`
- `POST /escrow/create` — `{ "from": "alice", "to": "bob", "amount": 20 }`
- `POST /escrow/release` — `{ "id": 1 }`
- `POST /escrow/refund` — `{ "id": 1 }`
- `POST /request` — `{ "from": "bob", "to": "alice", "amount": 15, "memo": "invoice #1" }`
- `POST /intent` — `{ "agent": "alice", "side": "sell", "amount": 2, "price": 8 }`

## What to capture for the submission

- **Screenshots**: the Overview tab (bots vs. human agents), the Market
  tab (price chart + order book mid-trade), and the Activity tab showing
  a mix of `auto` and `swap` entries with timestamps a few seconds apart
  — proof the events weren't all triggered by one click.
- **Video**: start the server, open `http://localhost:3000`, and simply
  let it sit for 20–30 seconds without touching anything. The order
  book, price chart, and activity feed should visibly update on their
  own — that's the autonomous behaviour in action. Optionally follow up
  with a manual tip/escrow/request to show the human-facing tools too.

## Roadmap toward higher tiers

- Replace the hardcoded agent list with real Sphere SDK identities
- Swap the in-memory state for actual Sphere SDK settlement calls
- Extend signed intents into fully verifiable on-chain-style receipts
- Add multiple trading pairs and per-pair order books
- Persist state across restarts

