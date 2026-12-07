#!/usr/bin/env node
// Fake OKX CLI for tests. Logs every call to $MOCK_LOG (plus whether OKX_API_KEY reached it). Equity from $MOCK_EQ.
const fs=require('fs');const a=process.argv.slice(2);
if(process.env.MOCK_LOG)fs.appendFileSync(process.env.MOCK_LOG,a.join(' ')+(process.env.OKX_API_KEY?' ENVKEY':'')+'\n');
const out=x=>{process.stdout.write(JSON.stringify(x));process.exit(0)};
if(process.env.MOCK_SLOW){const t=Date.now()+150;while(Date.now()<t);}
if(a[0]==='market'&&a[1]==='ticker')out([{instId:a[2],last:a[2].startsWith('BTC')?'60000':'150'}]);
if(a[0]==='market'&&a[1]==='instruments')out([{instId:a[a.indexOf('--instId')+1],instType:'SWAP',ctType:'linear',ctVal:a.join(' ').includes('BTC')?'0.01':'1'}]);
if(a[0]==='account'&&a[1]==='balance')out([{totalEq:process.env.MOCK_EQ||'1000'}]);
if(a[1]==='place')out([{ordId:'123',sCode:process.env.MOCK_SCODE||'0',sMsg:process.env.MOCK_SCODE?'rejected by exchange':''}]);
if(a[1]==='leverage')out([{lever:a[a.indexOf('--lever')+1]}]);
process.stderr.write('unknown');process.exit(1);
