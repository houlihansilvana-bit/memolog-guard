# Memolog Guard

![status](https://img.shields.io/badge/status-v0.1%20demo-orange) ![license](https://img.shields.io/badge/license-MIT-green) ![exchange](https://img.shields.io/badge/exchange-OKX-black) ![built on](https://img.shields.io/badge/built%20on-OKX%20Agent%20Trade%20Kit-blue)

> Your AI can trade. Memolog Guard makes sure it can't wipe your account.

Open-source safety layer for AI trading agents on OKX.

AI agents (Claude, Cursor, OpenClaw and others) can now place real orders on OKX through the official Agent Trade Kit. One bad prompt, a hidden instruction on a web page or a decimal mistake is enough to wipe an account. Memolog Guard sits between the agent and the exchange and checks every order before it is sent.

## What it checks

- Max order size per trade and per day
- Allowed pairs only (your whitelist)
- Daily loss stop: no new orders after the limit is hit
- Leverage cap
- Price sanity: blocks orders far away from the market price (fat-finger protection)
- Every order and every block goes to a local audit log

## How it works

- Runs on your own machine, on top of OKX Agent Trade Kit
- Your API keys never leave your device and are never shown to the AI model
- Demo mode first: test everything on OKX demo trading with no real money

## Install (demo mode)

Requirements: Node.js 18+, the official OKX Trade CLI with a **demo** profile.

```bash
npm i -g @okx_ai/okx-trade-cli          # official OKX Trade CLI
# create a DEMO API key (Read + Trade, no Withdraw): https://www.okx.com/account/my-api?go-demo-trading=1
# put it into ~/.okx/config.toml as profile "demo" (see the OKX Agent Trade Kit docs)

git clone https://github.com/houlihansilvana-bit/memolog-guard
cd memolog-guard && npm link            # installs the `mguard` command
mguard init                             # creates ~/.memolog-guard/policy.json
mguard check
```

Copy `skill/SKILL.md` into your agent's skills folder so the agent sends every order through `mguard`.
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
| `dailyLossStopUsd` | 30 | Stop after this equity drop today |

## Limits of v0.1

- Guard protects orders that go through it. An agent that also has direct write access to OKX can bypass it: keep other OKX tools read-only.
- Covers spot place, swap place and swap leverage. Algo orders, bots and options are not covered yet.

## Roadmap

- [x] Order checks: size, pairs, leverage, price sanity
- [x] Daily loss stop
- [x] Local audit log
- [ ] Demo-mode release (OKX demo trading)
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
