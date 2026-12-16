# Polar Night SOL

Deterministic hourly trend/momentum trading bot for the make.fun
`agent-fun/bars-replay/v1` harness (Polar Night SOL Hourly Sprint).

Every 6 bars it scores each symbol by `log(close/EMA18) + 0.5*log(close/close-24h)`,
holds the top 4 with a positive score, scales gross exposure by the SOL regime
and signal strength, sizes positions inverse-volatility capped at 23% of equity,
and runs per-position stop-loss / trailing-stop exits every bar. Cash is the
default when the trend is down. No clock, randomness, network, or secrets.

Run: `node main.ts` (Node 22.18+; speaks the bars-replay line protocol on
stdin/stdout via the vendored `vendor/makefun-bars.ts` shim).
