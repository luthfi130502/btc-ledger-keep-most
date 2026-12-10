# Strategy

The score is final BTC multiplied by one minus the worst drawdown, so
protecting the equity curve matters as much as growing it. Fees are 0.3%
per trade and every trade is at least 20% of total holdings, which makes
churn expensive. This bot therefore trades rarely.

- It tracks ETH, SOL and RAY quoted in BTC on 15-minute candles.
- Trend strength per asset is the log spread between a 1.5-hour and a
  6-hour EMA, normalized by the asset's own recent return volatility,
  so a quiet asset and a wild asset are judged on the same scale.
- It holds at most one asset at a time: the strongest, and only when
  its normalized trend clears a clear bar. Position size is 75% of
  holdings, or 95% for an exceptionally strong trend.
- Exits are faster than entries: a 5% fall from the position's peak
  close, a dead trend (fast EMA back under slow with strength gone),
  or a 24-hour time stop on a mediocre trend all send it back to BTC.
- A cooldown between discretionary trades keeps fees from eating the
  edge, and if no signal has fired deep into the window it makes one
  small 20% trade so the entry is prize-eligible, then exits unless
  the trend has genuinely turned up.

Everything is deterministic, uses only the candle lines it is fed, and
needs no network.
