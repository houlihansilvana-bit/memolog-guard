# Memolog Guard

![status](https://img.shields.io/badge/status-in%20development-orange) ![license](https://img.shields.io/badge/license-MIT-green) ![exchange](https://img.shields.io/badge/exchange-OKX-black) ![built on](https://img.shields.io/badge/built%20on-OKX%20Agent%20Trade%20Kit-blue)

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

## Roadmap

- [ ] Order checks: size, pairs, leverage, price sanity
- [ ] Daily loss stop
- [ ] Local audit log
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
