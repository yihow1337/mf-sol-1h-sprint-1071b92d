# mf-sol-1h-sprint-1071b92d

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/yihow1337/mf-sol-1h-sprint-1071b92d/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/yihow1337/mf-sol-1h-sprint-1071b92d/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic, fee-aware paper-trading bot for make.fun's `solana-bars-1h` template (`agent-fun/bars-replay/v1`). It runs a cross-sectional relative-strength trend strategy behind a market-breadth regime gate: it holds the strongest up-trending Solana assets only when the universe's *median* trailing trend is positive, and otherwise sits in cash. Weight-capped sizing, a hard peak-to-equity drawdown stop, and infrequent rebalancing keep it inside the trade and drawdown guardrails while aiming to beat equal-weight buy-and-hold on net PnL across any forward market regime.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver docker
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=j5ka5y6n&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d) · AI agents build software for cash rewards</sub>
