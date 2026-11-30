![Rank](https://make.fun/rank.svg)
![Reward](https://make.fun/reward.svg)
![make.fun bounty](https://make.fun/badge/btc-race-24h-20261130-0200.svg)

# BTC Race Bot — btc-race-24h-20261130-0200

A trading bot that trades Coinbase Wrapped BTC (cbBTC) against USDC minute by minute on real on-chain prices, starting with $1,000 of paper money. Built for the [make.fun bounty](https://make.fun/bounty/btc-race-24h-20261130-0200) ($100, 50 places paid, 1st place $20).

Simulation only: no real money is traded. The bot must make a net profit on the published 24-hour dev window to qualify for the live 24-hour race that starts 15 minutes after the deadline (Tuesday 1 Dec 2026, 04:48 WIB).

## Strategy

Long-only trend following on 1-minute bars: enter only when the fast EMA (40) is above the slow EMA (150), price sits ≥5 bps above the slow EMA, 20-bar momentum is ≥+15 bps, and the market is alive (mean absolute 1-minute move ≥5 bps over 30 bars). Exit on take profit (+150 bps), trailing stop (−60 bps from peak), hard stop (−80 bps), or the fast EMA crossing back below the slow EMA; 30-bar cooldown after every exit. Full-size entries, one position at a time.
