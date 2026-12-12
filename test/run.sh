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
t "H1 reduce-only close still allowed after loss stop" 0 env MOCK_POS='[{"instId":"BTC-USDT-SWAP","posSide":"net","pos":"1","notionalUsd":"600"}]' $G swap place --instId BTC-USDT-SWAP --side sell --ordType market --sz 0.05 --tdMode cross --reduceOnly
t "H1 spot sell still allowed after loss stop" 0 $G spot place --instId BTC-USDT --side sell --ordType market --sz 0.0003
export MOCK_EQ=1000
echo "--- C3 parallel orders vs daily cap"
H2=$(mktemp -d); MGUARD_HOME=$H2 $G init >/dev/null; MGUARD_HOME=$H2 setcode
for i in 1 2 3 4 5 6 7 8; do MOCK_SLOW=1 MGUARD_HOME=$H2 $G spot place --instId ETH-USDT --side buy --ordType market --sz 45 >/dev/null 2>&1 & done; wait
sent=$(grep -c '"SENT"' $H2/audit.jsonl); blocked=$(grep -c '"BLOCKED"' $H2/audit.jsonl); total=$(node -e "console.log(require('$H2/state.json').notional)")
c "C3 8 parallel x45 USD with 200 cap: 4 sent, 4 blocked, state 180 (got sent=$sent blocked=$blocked state=$total)" bash -c "[ $sent -eq 4 ] && [ $blocked -eq 4 ] && [ $total = 180 ]"
t "dry run does not send" 0 bash -c "n=\$(grep -c ' place ' $MOCK_LOG); $G spot place --instId SOL-USDT --side buy --ordType market --sz 5 --dry-run >/dev/null; m=\$(grep -c ' place ' $MOCK_LOG); [ \$n -eq \$m ]"
echo "--- before live mode: baseline, exposure, leverage"
H3=$(mktemp -d); MGUARD_HOME=$H3 $G init >/dev/null; MGUARD_HOME=$H3 setcode
MOCK_EQ=1000 MGUARD_HOME=$H3 $G check >/dev/null 2>&1
c "check fixes today's baseline (1000)" bash -c "[ \$(node -e \"console.log(require('$H3/state.json').startEq)\") = 1000 ]"
t "H2 equity down 40 vs check baseline, first order of the day -> loss stop" 2 env MOCK_EQ=960 MGUARD_HOME=$H3 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
H4=$(mktemp -d); MGUARD_HOME=$H4 $G init >/dev/null; MGUARD_HOME=$H4 setcode
MOCK_EQ=1000 MGUARD_HOME=$H4 $G spot place --instId PEPE-USDT --side buy --ordType market --sz 10 >/dev/null 2>&1
MOCK_EQ=1000 MGUARD_HOME=$H4 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10 --dry-run >/dev/null 2>&1
c "H2 baseline kept from a dry run (not only from a sent order)" bash -c "[ \$(node -e \"console.log(require('$H4/state.json').startEq)\") = 1000 ]"
t "H3 swap positions 480 USD + 30 USD order > 500 cap -> blocked" 2 env MOCK_POS='[{"instId":"ETH-USDT-SWAP","pos":"2","notionalUsd":"480"}]' $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 0.05 --tdMode cross
t "H3 spot BTC holding 490 USD + 20 USD buy > 500 cap -> blocked" 2 env MOCK_BTC_USD=490 $G spot place --instId BTC-USDT --side buy --ordType market --sz 20
t "H3 exposure 400 USD + 20 USD buy -> sent" 0 env MOCK_BTC_USD=400 $G spot place --instId BTC-USDT --side buy --ordType market --sz 20
t "H3 short position counts as exposure too" 2 env MOCK_POS='[{"instId":"ETH-USDT-SWAP","pos":"-2","notionalUsd":"-490"}]' $G spot place --instId BTC-USDT --side buy --ordType market --sz 20
t "H3 closing order allowed above the exposure cap" 0 env MOCK_POS='[{"instId":"BTC-USDT-SWAP","pos":"1","notionalUsd":"900"}]' $G swap place --instId BTC-USDT-SWAP --side sell --ordType market --sz 0.05 --tdMode cross --reduceOnly
t "H4 current leverage 20x set outside mguard -> swap order blocked" 2 env MOCK_LEVER=20 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 0.05 --tdMode cross
t "H4 unknown current leverage -> blocked (fail closed)" 2 env MOCK_LEVER=none $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 0.05 --tdMode cross
c "H4 leverage read with the order's margin mode" grep -q -- "swap get-leverage --instId BTC-USDT-SWAP --mgnMode cross" $MOCK_LOG
t "H7 non-USD quote pair (ETH-BTC) -> blocked" 2 bash -c "node -e \"const f=process.env.MGUARD_HOME+'/policy.json';const p=require(f);p.allowedPairs.push('ETH-BTC');require('fs').writeFileSync(f,JSON.stringify(p))\" && $G spot place --instId ETH-BTC --side buy --ordType limit --sz 0.01 --px 0.05"
t "countSpotHoldings false: spot BTC 490 USD ignored, 20 USD buy -> sent" 0 bash -c "H5=\$(mktemp -d); MGUARD_HOME=\$H5 $G init --builderCode MEMO1 >/dev/null && node -e \"const f='\$H5/policy.json';const p=require(f);p.countSpotHoldings=false;require('fs').writeFileSync(f,JSON.stringify(p))\" && MOCK_BTC_USD=490 MGUARD_HOME=\$H5 $G spot place --instId BTC-USDT --side buy --ordType market --sz 20"
t "M3 --px on a market order -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10 --px 60000
t "init with invalid builder code -> refused" 1 env MGUARD_HOME=$(mktemp -d) $G init --builderCode 'bad code!'
c "check shows open exposure" bash -c "MOCK_BTC_USD=123 $G check | grep -q '\"openExposureUsd\": 123'"
echo "--- red-team v0.3 regressions (12.12)"
H6=$(mktemp -d); MGUARD_HOME=$H6 $G init --builderCode MEMO1 >/dev/null
R="env MGUARD_HOME=$H6 MOCK_EQ=900"
HEDGE_LONG='[{"instId":"BTC-USDT-SWAP","posSide":"long","pos":"1","notionalUsd":"600"}]'
t "C1 hedge: buy long --reduceOnly with no position -> blocked (OKX would open it)" 2 $R MOCK_LEVER=20 $G swap place --instId BTC-USDT-SWAP --side buy --posSide long --ordType market --sz 5 --tdMode cross --reduceOnly
t "C1 hedge: buy long --reduceOnly with a long open (adds, not reduces) -> blocked" 2 $R MOCK_POS="$HEDGE_LONG" $G swap place --instId BTC-USDT-SWAP --side buy --posSide long --ordType market --sz 0.5 --tdMode cross --reduceOnly
t "C1 hedge: sell long --reduceOnly against an open long -> allowed as closing" 0 $R MOCK_POS="$HEDGE_LONG" $G swap place --instId BTC-USDT-SWAP --side sell --posSide long --ordType market --sz 0.5 --tdMode cross --reduceOnly
t "C1 net: reduceOnly bigger than the open position -> blocked" 2 $R MOCK_POS='[{"instId":"BTC-USDT-SWAP","posSide":"net","pos":"0.2","notionalUsd":"120"}]' $G swap place --instId BTC-USDT-SWAP --side sell --ordType market --sz 0.5 --tdMode cross --reduceOnly
H7=$(mktemp -d); MGUARD_HOME=$H7 $G init --builderCode MEMO1 >/dev/null
t "H1 timeout after send -> exit 3 UNKNOWN" 3 env MGUARD_HOME=$H7 MOCK_TIMEOUT=1 $G spot place --instId BTC-USDT --side buy --ordType market --sz 45
c "H1 unknown result keeps the daily reservation (45)" bash -c "[ \$(node -e \"console.log(require('$H7/state.json').notional)\") = 45 ] && grep -q UNKNOWN $H7/audit.jsonl"
t "M4 sCode rejection with exit 1 (real CLI) -> REJECTED, reservation returned" 3 env MGUARD_HOME=$H7 MOCK_SCODE=51008 $G spot place --instId BTC-USDT --side buy --ordType market --sz 20
c "M4 rejected order not counted (still 45)" bash -c "[ \$(node -e \"console.log(require('$H7/state.json').notional)\") = 45 ] && grep -q REJECTED $H7/audit.jsonl"
H8=$(mktemp -d); MGUARD_HOME=$H8 $G init --builderCode MEMO1 >/dev/null
t "M1 empty equity -> blocked, no baseline" 2 env MGUARD_HOME=$H8 MOCK_EQ=empty $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
c "M1 baseline not poisoned by an empty read" bash -c "[ ! -f $H8/state.json ] || [ \$(node -e \"console.log(require('$H8/state.json').startEq)\") = null ]"
t "M2 positions reply not a list -> blocked" 2 env MOCK_POS='{"x":1}' $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
t "M2 open position with empty notionalUsd -> blocked" 2 env MOCK_POS='[{"instId":"ETH-USDT-SWAP","pos":"1","notionalUsd":""}]' $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
t "M3 unknown flag (--slTriggerPx) -> blocked, not silently dropped" 2 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 0.05 --tdMode cross --slTriggerPx 59000
t "M3 swap --tdMode cash -> blocked" 2 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 0.05 --tdMode cash
t "M3 --ordType elp -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType elp --sz 10 --px 60000
t "L6 unknown policy key (typo) -> refused" 1 bash -c "H9=\$(mktemp -d); MGUARD_HOME=\$H9 $G init --builderCode MEMO1 >/dev/null && node -e \"const f='\$H9/policy.json';const p=require(f);p.maxOrderUSD=1;require('fs').writeFileSync(f,JSON.stringify(p))\" && MGUARD_HOME=\$H9 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10"
c "check shows the active builder code" bash -c "$G check | grep -q '\"builderCode\": \"MEMO1\"'"
HL=$(mktemp -d); MGUARD_HOME=$HL $G init --builderCode MEMO1 >/dev/null; echo other > $HL/lock; touch -d '-400 seconds' $HL/lock
t "H2 lock untouched 400 s -> stale, order goes through" 0 env MGUARD_HOME=$HL $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
echo other > $HL/lock; touch -d '-120 seconds' $HL/lock
t "H2 lock 120 s old is not stolen (was 60 s) -> busy after waiting" 4 env MGUARD_HOME=$HL $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
c "H2 foreign lock not deleted by the waiting process" bash -c "[ \$(cat $HL/lock) = other ]"
echo "---- $ok passed, $bad failed"
[ $bad -eq 0 ]
