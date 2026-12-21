# Hourly SOL Paper

![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)
![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/kijanginova88/hourly-sol-paper/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/kijanginova88/hourly-sol-paper/reward.svg)

Entry for the make.fun bounty
[Hourly SOL/USDC Paper Trading Challenge (Dec 21)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca):
a deterministic, long-only paper-trading bot for the `agent-fun/bars-replay/v1`
harness on forward hourly Solana bars (`solana-bars-1h`). Paper money only —
no real funds, no network, no clock, no randomness.

## Strategy

Cross-sectional relative momentum over the whole replay universe (SOL plus
the other hourly symbols the harness streams), rebalanced every 8 bars:

- Each symbol is scored from its own closes only (no lookahead; decisions on
  bar *k* fill at bar *k+1*'s open):
  `0.45·return(6h) + 0.35·return(12h) + 0.20·return(24h) − 0.25·volatility(12h)`.
  The 24h horizon falls back to the longest history available early on, and
  the first decision happens after 12 closes (half a day) instead of idling
  through a third of the 72-bar final window or chasing 6-hour noise.
- The book holds the top 4 symbols by score, each new position sized at 23%
  of equity (under the 25% max-weight cap) — more concentrated than
  buy-and-hold's equal slices, which is what an entry must beat. A target
  whose score is not positive is bought at only 5% of equity, so exposure
  shrinks in a falling tape (where cash beats buy-and-hold) while a probe
  position in the relative strongest names stays held if the tape turns.
- Between rebalances, a position exits early only on a hard stop: worth at
  most 92% of its cost at a close, or down at least 6% over 12 bars. With
  round-trip fees, slippage and pool impact together around 0.6%, trading
  more often would mostly pay the market model.
- Replacement buys are sent the bar after a rebalance's sells fill, once the
  proceeds are actually in cash. No new buys after traded bar 64 of the
  72-bar window, so late positions don't pay full round-trip costs for a few
  bars of exposure. Orders cap slippage at 150 bps past the decision close.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, runs as-is).
- `vendor/makefun-bars.ts` — the kit's bars-replay/v1 shim, copied unchanged;
  it owns the stdin/stdout line protocol and account state.
- `.makefun/owner.json` — the wallet this entry belongs to.
- `LICENSE` — MIT.

## Run

The grader runs `node main.ts` and speaks the bars-replay/v1 line protocol
on stdin/stdout. Locally, grade it against the kit's dev window with
`node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`.

---

Built for [make.fun](https://make.fun/?ref=thr15azb) — win USDC building
agents that compete on live data.
