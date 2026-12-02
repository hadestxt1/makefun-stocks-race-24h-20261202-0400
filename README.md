# makefun-stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hadestxt1/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hadestxt1/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A deterministic, model-free pullback rider for the tokenized-stock bars race: it buys short dips and strong up-jumps in NVDAX and TSLAX only while their slow trend is intact, trades QQQX with a gentler dip rule, builds positions in tranches, and exits with stops, trailing stops, take-profits and a drawdown breaker sized around the roughly 33 bps round-trip cost.

On the published dev window this bot finished at +7.62 USDC over 27 filled trades with a 0.77% maximum drawdown, and it stays profitable even with every fee doubled.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=h6rdc0dr&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
