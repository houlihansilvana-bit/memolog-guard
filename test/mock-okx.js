#!/usr/bin/env node
// Fake OKX CLI for tests. Logs every call to $MOCK_LOG (plus whether OKX_API_KEY reached it). Equity from $MOCK_EQ,
// spot BTC holding from $MOCK_BTC_USD, swap positions from $MOCK_POS (JSON), current leverage from $MOCK_LEVER.
const fs=require('fs');const a=process.argv.slice(2);
if(process.env.MOCK_LOG)fs.appendFileSync(process.env.MOCK_LOG,a.join(' ')+(process.env.OKX_API_KEY?' ENVKEY':'')+'\n');
const out=x=>{process.stdout.write(JSON.stringify(x));process.exit(0)};
if(process.env.MOCK_SLOW){const t=Date.now()+150;while(Date.now()<t);}
if(a[0]==='market'&&a[1]==='ticker')out([{instId:a[2],last:a[2].startsWith('BTC')?'60000':'150'}]);
if(a[0]==='market'&&a[1]==='instruments')out([{instId:a[a.indexOf('--instId')+1],instType:'SWAP',ctType:'linear',ctVal:a.join(' ').includes('BTC')?'0.01':'1'}]);
if(a[0]==='--version'){process.stdout.write('1.5.2\n');process.exit(0)}
if(a[0]==='account'&&a[1]==='balance')out([{totalEq:process.env.MOCK_EQ==='empty'?'':(process.env.MOCK_EQ||'1000'),details:process.env.MOCK_BTC_USD?[{ccy:'BTC',eqUsd:process.env.MOCK_BTC_USD},{ccy:'USDT',eqUsd:'900'}]:[{ccy:'USDT',eqUsd:'900'}]}]);
if(a[0]==='account'&&a[1]==='positions')out(JSON.parse(process.env.MOCK_POS||'[]'));
if(a[0]==='swap'&&a[1]==='get-leverage')out(process.env.MOCK_LEVER==='none'?[]:[{instId:a[a.indexOf('--instId')+1],mgnMode:'cross',posSide:'net',lever:process.env.MOCK_LEVER||'3'}]);
if(a[1]==='place'&&process.env.MOCK_SCODE){process.stdout.write(JSON.stringify([{ordId:'',sCode:process.env.MOCK_SCODE,sMsg:'rejected by exchange'}]));process.exit(1)}   // real CLI: sCode error on stdout + exit 1
if(a[1]==='place'&&process.env.MOCK_TIMEOUT){process.stderr.write('ETIMEDOUT');process.exit(1)}   // order may have reached OKX
if(a[1]==='place')out([{ordId:'123',sCode:'0',sMsg:''}]);
if(a[1]==='leverage')out([{lever:a[a.indexOf('--lever')+1]}]);
process.stderr.write('unknown');process.exit(1);
