# TurnDip Ladder — cbBTC 24h race bot

A deterministic 1-minute trading bot for the make.fun `btc-race-24h-20261202-1800`
bounty. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute
on-chain bars, starting with $1,000 of paper money, long only.

## Strategy

Buy the turn off a dip below the 30-bar mean, ladder once if it drops
further, bank the swing. Cut losers at −35 bps, let winners run to +90 bps.

- **Entry:** the close is ≥ 24 bps below its 30-bar simple mean **and** the
  last bar turned up ≥ 1 bp (buy the turn, not the falling knife). One lot
  of $350.
- **Ladder:** one extra $350 lot if the price falls ≥ 35 bps below the
  blended average entry (averages down into the dip). Max 2 lots, $700.
- **Exit:** take profit at +110 bps vs the average entry; a trailing exit
  once +60 bps in profit if the price falls ≥ 25 bps from its peak since
  entry; hard stop at −40 bps vs the average entry; max hold 400 bars.
- **Cooldown:** 2 bars after an exit before a new entry.
- **Orders:** at most one per batch, `max_slippage_bps` 200, long only.

The replay fills an order decided on bar *k* at bar *k+1*'s open, so every
decision uses only closes the harness has already sent. No wall clock, no
network, no randomness: two runs on the same data reply byte for byte.

## Why this shape

On the frozen 24h dev window (2 Dec 18:00Z – 3 Dec 18:00Z, BTC $60,467 →
$59,525, a slow −156 bps drift with small wiggles) the forward edge lives
in the bounce after a dip: a 15-bar drop ≥ 70 bps is followed by +20.8 bps
on average over the next 16 bars, and the price spends most of its time
below its 30-bar mean. Breakouts and trend filters lose on this window
(the trend is down), and fixed small take-profits bleed out to the ~14–26
bps round-trip cost. The winning shape is therefore few, patient trades:
buy the confirmed turn, average down once, hold the swing for up to ~90
bps, cut it at −35 bps. The same parameters also profit on the previous
24h window (1 Dec, a +287 bps rising window), so the edge is not fitted
to one window's direction.

## Local grade (offline sim, exact harness fill model)

- Dev window: **+$9.67** net PnL, 17 trades, win rate 0.50, max drawdown
  0.88%, fees $3.08 (PnL at 2x fees ≈ +$6.59).
- Previous 24h window (out-of-sample): **+$17.58**.
- Dev halves: −$0.04 / +$4.40.

## Files

- `main.ts` — the bot (Node 22, standard library only, wire protocol
  written directly in the file).
- `README.md` — this file.
- `LICENSE` — MIT.

## Run

Grade locally with the kit CLI:

```
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver process
```
