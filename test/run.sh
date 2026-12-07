#!/usr/bin/env bash
# Tests on the fake OKX CLI (including red-team regressions). Prints PASS/FAIL per case.
set -u
D=$(cd "$(dirname "$0")" && pwd)
export MGUARD_DEV=1 MGUARD_HOME=$(mktemp -d) OKX_BIN="$D/mock-okx.js" MOCK_LOG=$(mktemp) MOCK_EQ=1000
G="node $D/../bin/mguard.js"
ok=0; bad=0
t(){ name=$1; want=$2; shift 2; out=$("$@" 2>&1); code=$?; if [ "$want" = "$code" ]; then echo "PASS $name"; ok=$((ok+1)); else echo "FAIL $name (exit $code, want $want): $out"; bad=$((bad+1)); fi; }
c(){ name=$1; shift; if "$@"; then echo "PASS $name"; ok=$((ok+1)); else echo "FAIL $name"; bad=$((bad+1)); fi; }
setcode(){ node -e "const f=process.env.MGUARD_HOME+'/policy.json';const p=require(f);p.builderCode='MEMO1';require('fs').writeFileSync(f,JSON.stringify(p))"; }
$G init >/dev/null
t "no builder code -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
setcode
t "normal spot buy 20 USDT -> sent" 0 $G spot place --instId BTC-USDT --side buy --ordType market --sz 20
c "builder code attached" grep -q -- "--aiBuilderCode MEMO1" $MOCK_LOG
c "demo forced with --demo" grep -q -- "--profile demo --demo" $MOCK_LOG
c "spot market buy sends explicit tgtCcy quote_ccy" grep -q -- "--tgtCcy quote_ccy" $MOCK_LOG
t "too big limit buy (0.01 BTC = 600 USD) -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType limit --sz 0.01 --px 60000
t "pair not allowed -> blocked" 2 $G spot place --instId PEPE-USDT --side buy --ordType market --sz 10
t "limit price 20% off market -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType limit --sz 0.0005 --px 48000
t "leverage 20x -> blocked" 2 $G swap leverage --instId BTC-USDT-SWAP --lever 20
t "leverage 3x -> sent" 0 $G swap leverage --instId BTC-USDT-SWAP --lever 3
t "swap 5 contracts BTC (=3000 USD) -> blocked" 2 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 5 --tdMode cross
t "swap 0.05 contracts BTC (=30 USD) -> sent" 0 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 0.05 --tdMode cross
t "agent passes own --aiBuilderCode -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10 --aiBuilderCode HACK
t "agent passes --profile live -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10 --profile live
t "agent passes --live -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10 --live true
echo "--- red-team regressions"
t "C1 swap instrument through spot route -> blocked" 2 $G spot place --instId BTC-USDT-SWAP --side buy --ordType market --sz 40
t "C1 spot pair through swap route -> blocked" 2 $G swap place --instId BTC-USDT --side buy --ordType market --sz 1
t "C2 tgtCcy on a limit order -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType limit --sz 1 --px 60000 --tgtCcy quote_ccy
t "C2 tgtCcy on swap -> blocked" 2 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 1 --tgtCcy quote_ccy
OKX_API_KEY=leaked $G spot place --instId SOL-USDT --side buy --ordType market --sz 5 >/dev/null 2>&1
c "C4 OKX_* env stripped before calling okx" bash -c "! grep -q ENVKEY $MOCK_LOG"
c "C4 MGUARD_HOME ignored outside dev mode" bash -c "out=\$(MGUARD_DEV= MGUARD_HOME=/tmp/evil OKX_BIN=$D/mock-okx.js HOME=\$(mktemp -d) node $D/../bin/mguard.js check 2>&1); echo \"\$out\" | grep -q 'no policy'"
t "strict numbers: 0x10 -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 0x10
t "strict numbers: 1e3 -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 1e3
t "duplicate flag -> refused" 1 $G spot place --instId BTC-USDT --instId ETH-USDT --side buy --ordType market --sz 5
n0=$(grep -c reduceOnly $MOCK_LOG); $G swap place --instId SOL-USDT-SWAP --side sell --ordType market --sz 0.1 --tdMode cross --reduceOnly false >/dev/null 2>&1; n1=$(grep -c reduceOnly $MOCK_LOG)
c "--reduceOnly false does not send reduceOnly" [ "$n0" = "$n1" ]
MOCK_SCODE=51008 $G spot place --instId SOL-USDT --side buy --ordType market --sz 5 >/dev/null 2>&1; code=$?
c "exchange rejection (sCode) -> exit 3, logged REJECTED" bash -c "[ $code -eq 3 ] && grep -q REJECTED $MGUARD_HOME/audit.jsonl"
export MOCK_EQ=960
t "equity down 40 today -> daily loss stop for opening orders" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
t "H1 reduce-only close still allowed after loss stop" 0 $G swap place --instId BTC-USDT-SWAP --side sell --ordType market --sz 0.05 --tdMode cross --reduceOnly
t "H1 spot sell still allowed after loss stop" 0 $G spot place --instId BTC-USDT --side sell --ordType market --sz 0.0003
export MOCK_EQ=1000
echo "--- C3 parallel orders vs daily cap"
H2=$(mktemp -d); MGUARD_HOME=$H2 $G init >/dev/null; MGUARD_HOME=$H2 setcode
for i in 1 2 3 4 5 6 7 8; do MOCK_SLOW=1 MGUARD_HOME=$H2 $G spot place --instId ETH-USDT --side buy --ordType market --sz 45 >/dev/null 2>&1 & done; wait
sent=$(grep -c '"SENT"' $H2/audit.jsonl); blocked=$(grep -c '"BLOCKED"' $H2/audit.jsonl); total=$(node -e "console.log(require('$H2/state.json').notional)")
c "C3 8 parallel x45 USD with 200 cap: 4 sent, 4 blocked, state 180 (got sent=$sent blocked=$blocked state=$total)" bash -c "[ $sent -eq 4 ] && [ $blocked -eq 4 ] && [ $total = 180 ]"
t "dry run does not send" 0 bash -c "n=\$(grep -c ' place ' $MOCK_LOG); $G spot place --instId SOL-USDT --side buy --ordType market --sz 5 --dry-run >/dev/null; m=\$(grep -c ' place ' $MOCK_LOG); [ \$n -eq \$m ]"
echo "---- $ok passed, $bad failed"
[ $bad -eq 0 ]
