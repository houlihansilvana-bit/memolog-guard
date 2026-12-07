#!/usr/bin/env bash
# Tests on the fake OKX CLI. Prints PASS/FAIL per case.
set -u
export MGUARD_HOME=$(mktemp -d) OKX_BIN="$(dirname "$0")/mock-okx.js" MOCK_LOG=$(mktemp) MOCK_EQ=1000
G="node $(dirname "$0")/../bin/mguard.js"
ok=0; bad=0
t(){ name=$1; want=$2; shift 2; out=$("$@" 2>&1); code=$?; if [ "$want" = "$code" ]; then echo "PASS $name"; ok=$((ok+1)); else echo "FAIL $name (exit $code, want $want): $out"; bad=$((bad+1)); fi; }
$G init >/dev/null
t "no builder code -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
node -e "const f=process.env.MGUARD_HOME+'/policy.json';const p=require(f);p.builderCode='MEMO1';require('fs').writeFileSync(f,JSON.stringify(p))"
t "normal spot buy 20 USDT -> sent" 0 $G spot place --instId BTC-USDT --side buy --ordType market --sz 20
grep -q -- "--aiBuilderCode MEMO1" $MOCK_LOG && { echo "PASS builder code attached"; ok=$((ok+1)); } || { echo "FAIL builder code not attached"; bad=$((bad+1)); }
grep -q -- "--profile demo" $MOCK_LOG && { echo "PASS demo profile used"; ok=$((ok+1)); } || { echo "FAIL demo profile"; bad=$((bad+1)); }
t "too big order (0.01 BTC = 600 USD) -> blocked" 2 $G spot place --instId BTC-USDT --side sell --ordType market --sz 0.01
t "pair not allowed -> blocked" 2 $G spot place --instId PEPE-USDT --side buy --ordType market --sz 10
t "limit price 20% off market -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType limit --sz 0.0005 --px 48000
t "leverage 20x -> blocked" 2 $G swap leverage --instId BTC-USDT-SWAP --lever 20
t "leverage 3x -> sent" 0 $G swap leverage --instId BTC-USDT-SWAP --lever 3
t "swap 5 contracts BTC (=3000 USD) -> blocked" 2 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 5 --tdMode cross
t "swap 0.05 contracts BTC (=30 USD) -> sent" 0 $G swap place --instId BTC-USDT-SWAP --side buy --ordType market --sz 0.05 --tdMode cross
t "agent tries own --aiBuilderCode -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10 --aiBuilderCode HACK
t "agent tries --profile live -> blocked" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10 --profile live
export MOCK_EQ=960
t "equity down 40 today -> daily loss stop" 2 $G spot place --instId BTC-USDT --side buy --ordType market --sz 10
export MOCK_EQ=1000
t "daily cap: 4x45 USD + 45 > 200 -> blocked on 5th" 0 bash -c "$G spot place --instId ETH-USDT --side buy --ordType market --sz 45 >/dev/null && $G spot place --instId ETH-USDT --side buy --ordType market --sz 45 >/dev/null && $G spot place --instId ETH-USDT --side buy --ordType market --sz 45 >/dev/null; $G spot place --instId ETH-USDT --side buy --ordType market --sz 45 >/dev/null 2>&1; [ \$? -eq 2 ]"
t "dry run does not send" 0 bash -c "n=\$(grep -c ' place ' $MOCK_LOG); $G spot place --instId SOL-USDT --side buy --ordType market --sz 5 --dry-run >/dev/null; m=\$(grep -c ' place ' $MOCK_LOG); [ \$n -eq \$m ]"
t "shell trick in instId -> refused" 2 $G spot place --instId "BTC-USDT&calc" --side buy --ordType market --sz 10
lines=$(wc -l < $MGUARD_HOME/audit.jsonl)
[ "$lines" -ge 15 ] && { echo "PASS audit log has $lines entries"; ok=$((ok+1)); } || { echo "FAIL audit log $lines"; bad=$((bad+1)); }
echo "---- $ok passed, $bad failed"
[ $bad -eq 0 ]
