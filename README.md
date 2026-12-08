# Memolog Guard

![status](https://img.shields.io/badge/status-experimental%20demo%20only-red) ![license](https://img.shields.io/badge/license-MIT-green) ![exchange](https://img.shields.io/badge/exchange-OKX-black) ![built on](https://img.shields.io/badge/built%20on-OKX%20Agent%20Trade%20Kit-blue)

> Limits for AI trading agents on OKX: order size, daily cap, leverage, price sanity, loss stop.

> **Experimental (v0.3). Start on demo trading. If you go live, use a separate sub-account with a small balance.**

Open-source safety layer for AI trading agents on OKX.

AI agents (Claude, Cursor, OpenClaw and others) can now place real orders on OKX through the official Agent Trade Kit. One bad prompt, a hidden instruction on a web page or a decimal mistake is enough to wipe an account. Memolog Guard sits between the agent and the exchange and checks every order before it is sent.

## What it checks

- Max order size per trade and per day
- Max total open exposure (swap positions + spot holdings of your pairs)
- Allowed pairs only (your whitelist)
- Daily loss stop: no new orders after the limit is hit
- Leverage cap, including leverage that was set outside mguard (web app, raw CLI)
- Price sanity: blocks orders far away from the market price (fat-finger protection)
- Every order and every block goes to a local audit log

## How it works

- Runs on your own machine, on top of OKX Agent Trade Kit
- Your API keys stay on your device (in the OKX CLI config); mguard never sends them anywhere
- Demo mode first: test everything on OKX demo trading with no real money

## Install (demo mode)

Requirements: Node.js 18+, the official OKX Trade CLI with a **demo** profile.

```bash
npm i -g @okx_ai/okx-trade-cli          # official OKX Trade CLI
# create a DEMO API key (Read + Trade, no Withdraw): https://www.okx.com/account/my-api?go-demo-trading=1
# put it into ~/.okx/config.toml as profile "demo" (see the OKX Agent Trade Kit docs)

npm i -g github:houlihansilvana-bit/memolog-guard   # installs the `mguard` command
mguard init                             # creates ~/.memolog-guard/policy.json
mguard check
```

Add the agent skill so the agent sends every order through `mguard`:

```bash
npx skills add houlihansilvana-bit/memolog-guard
```

Or copy `skills/memolog-guard/SKILL.md` into your agent's skills folder by hand.
If you also connect the OKX MCP server, run it with `--read-only`.

## Usage

```bash
mguard spot place --instId BTC-USDT --side buy --ordType market --sz 20 --dry-run
mguard spot place --instId BTC-USDT --side buy --ordType market --sz 20
mguard swap leverage --instId BTC-USDT-SWAP --lever 3
mguard log 20
```

Blocked orders exit with code 2 and a reason, for example:

```
mguard: BLOCKED
- order notional 600.00 USD > maxOrderUsd 50
```

## Policy (`~/.memolog-guard/policy.json`)

| Field | Default | Meaning |
| --- | --- | --- |
| `profile` | `demo` | OKX CLI profile. Live needs `allowLive: true` |
| `allowedPairs` | BTC, ETH, SOL spot and swaps | Whitelist |
| `maxOrderUsd` | 50 | Max size of one order |
| `maxDailyUsd` | 200 | Max total size per UTC day |
| `maxLeverage` | 3 | Max leverage |
| `maxPriceDeviationPct` | 3 | Limit price vs last price |
| `dailyLossStopUsd` | 30 | Stop after this equity drop since the first mguard call of the UTC day |
| `maxOpenNotionalUsd` | 500 | Max total open exposure: swap positions + spot holdings of your pairs' coins |
| `countSpotHoldings` | `true` | Set `false` if coins already on the account (long-term holdings, demo starter coins) should not count as exposure |
| `builderCode` | Memolog code | OKX AI Builder attribution code (see above) |

## Attribution and fees (please read)

Orders sent through mguard carry an OKX AI Builder Code (`builderCode` in the policy). The code costs you nothing: your trading fees stay the same. OKX shares part of the fees it already charges with the code owner. The default setup uses the Memolog code, which is how this free tool is funded. You can see the code in every audit-log line and change it in `policy.json`.

## Daily loss stop: run `check` after midnight UTC

The loss stop compares equity with a baseline taken at the first mguard call of the UTC day (an order, a dry run, a blocked order or `mguard check`). For an exact 00:00 UTC baseline, run `mguard check` from cron a few minutes after midnight UTC:

```bash
5 0 * * * mguard check >/dev/null 2>&1
```

## Limits of v0.3

- Guard protects only orders that go through it. An agent with a shell can call the OKX CLI directly or edit the policy and state files, so mguard is a seatbelt, not a lock. For real protection use a separate sub-account with a small balance, run the OKX MCP server with `--read-only`, and restrict the API key to the coins you trade. If you restrict the key by coin, include the quote currency (USDT) too, otherwise OKX refuses every order with error 50123.
- OKX does not validate the Builder Code when an order is placed: a mistyped code is accepted and stored as the order tag, but nothing is attributed. Copy the code exactly and check the first order in the AI Builder dashboard.
- Equity is the whole trading account, including coins you simply hold there: if long-term holdings sit on the same account, their price moves alone can trip the loss stop. Give the agent its own sub-account. Moving funds between funding and trading accounts moves the baseline. Unrealized PnL is included.
- Open exposure counts filled positions and holdings. Unfilled limit orders count only toward the daily cap.
- Covers spot place, swap place and swap leverage on USDT-margined (linear) swaps and USDT/USDC spot pairs. Closing orders (swap `--reduceOnly`, spot sells) are never blocked by the daily cap, the exposure cap or the loss stop. Algo orders (TP/SL), bots, options and inverse contracts are not covered yet.

### Changes in v0.3
- Loss baseline is fixed at the first mguard call of the day, not only at the first sent order; `mguard check` fixes it too and shows equity, baseline and open exposure.
- New `maxOpenNotionalUsd` cap on total open exposure (positions over many days could grow without limit before).
- Swap orders read the current leverage first and are blocked if it is above `maxLeverage`.
- Spot pairs must be quoted in USDT or USDC; `--px` on a market order is refused; `mguard init --builderCode` validates the code.

## Roadmap

- [x] Order checks: size, pairs, leverage, price sanity
- [x] Daily loss stop
- [x] Local audit log
- [x] Demo-mode release (OKX demo trading)
- [x] Exposure cap, leverage check at order time, midnight loss baseline (v0.3)
- [ ] Listing on OKX Skills Marketplace, skills.sh, ClawHub
- [ ] Live-mode release

## Who builds it

Memolog: crypto tools builder. Wallet radar, whale and chain-volume alert bots running 24/7.

- X: https://x.com/rq_crypto
- Telegram: https://t.me/rqcrypt

## Disclaimer

A safety tool, not trading advice. It reduces risk, it does not remove it. Use at your own risk.

## License

MIT
