#!/usr/bin/env node
// Memolog Guard v0.1: safety layer between an AI agent and the OKX Trade CLI.
// Every order-producing command goes through policy checks, gets the AI Builder Code, and is written to an audit log.
// Usage: mguard init | mguard check | mguard spot place ... | mguard swap place ... | mguard swap leverage ... | mguard log [n]
// Add --dry-run to see the decision without sending the order.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = process.env.MGUARD_HOME || path.join(os.homedir(), '.memolog-guard');
const POLICY = path.join(HOME, 'policy.json');
const AUDIT = path.join(HOME, 'audit.jsonl');
const STATE = path.join(HOME, 'state.json');
const WIN = process.platform === 'win32';
const OKX = process.env.OKX_BIN || (WIN ? 'okx.cmd' : 'okx');
const SAFE = /^[A-Za-z0-9._:-]+$/;   // every value passed to okx must look like this (no shell tricks on Windows)

const DEFAULT_POLICY = {
  builderCode: '',            // your OKX AI Builder Code (1-16 letters/digits). Orders are refused without it.
  profile: 'demo',            // OKX CLI profile from ~/.okx/config.toml. Start with demo.
  allowLive: false,           // must be true to send orders with a non-demo profile
  allowedPairs: ['BTC-USDT', 'ETH-USDT', 'SOL-USDT', 'BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP'],
  maxOrderUsd: 50,            // max notional of one order, USD
  maxDailyUsd: 200,           // max total notional of all orders per UTC day, USD
  maxLeverage: 3,             // max leverage for swaps
  maxPriceDeviationPct: 3,    // limit price may differ from the last price by at most this %
  dailyLossStopUsd: 30,       // no new orders after equity fell this much since the first order of the UTC day
};

function die(msg, code) { process.stderr.write('mguard: ' + msg + '\n'); process.exit(code || 1); }
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n'); }
function audit(rec) { fs.mkdirSync(HOME, { recursive: true }); fs.appendFileSync(AUDIT, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n'); }
function today() { return new Date().toISOString().slice(0, 10); }

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith('--')) opt[k] = true; else { opt[k] = n; i++; }
    } else pos.push(a);
  }
  return { pos, opt };
}

function okx(args, profile) {
  const full = args.concat(['--json']).concat(profile ? ['--profile', profile] : []);
  for (const x of full) if (!SAFE.test(String(x))) throw new Error('unsafe value: ' + JSON.stringify(x));
  let out;
  try { out = execFileSync(OKX, full, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, shell: WIN && !process.env.OKX_BIN }); }
  catch (e) { throw new Error('okx ' + args.slice(0, 2).join(' ') + ' failed: ' + String((e.stderr || e.message || '')).trim().slice(0, 300)); }
  try { return JSON.parse(out); } catch (e) { throw new Error('okx ' + args.slice(0, 2).join(' ') + ' returned non-JSON'); }
}
const first = r => (Array.isArray(r) ? r[0] : (r && Array.isArray(r.data) ? r.data[0] : r)) || {};

function loadPolicy() {
  const p = readJson(POLICY, null);
  if (!p) die('no policy. Run: mguard init');
  return { ...DEFAULT_POLICY, ...p };
}

function checkCommon(p, o) {
  const problems = [];
  if (!/^[A-Za-z0-9]{1,16}$/.test(String(p.builderCode || ''))) problems.push('builderCode missing or invalid in ' + POLICY + ' (1-16 letters/digits)');
  if (p.profile !== 'demo' && !p.allowLive) problems.push('profile "' + p.profile + '" is not demo and allowLive is false');
  if (o.profile && o.profile !== p.profile) problems.push('--profile is set by the policy, not by the caller');
  if (o.aiBuilderCode || o.tag) problems.push('builder code is added by mguard, do not pass --aiBuilderCode or --tag');
  if (!o.instId) problems.push('--instId is required');
  else if (!p.allowedPairs.includes(String(o.instId))) problems.push(o.instId + ' is not in allowedPairs');
  return problems;
}

function lossStop(p, problems) {
  const st = readJson(STATE, {});
  if (st.day !== today()) { st.day = today(); st.startEq = null; st.notional = 0; }
  let eq = null;
  try { const b = first(okx(['account', 'balance'], p.profile)); eq = Number(b.totalEq); } catch (e) { problems.push('cannot read account equity: ' + e.message); }
  if (Number.isFinite(eq)) {
    if (st.startEq === null) st.startEq = eq;
    const drop = st.startEq - eq;
    if (drop >= p.dailyLossStopUsd) problems.push('daily loss stop: equity down ' + drop.toFixed(2) + ' USD today (limit ' + p.dailyLossStopUsd + ')');
  }
  return st;
}

function placeOrder(kind, o, dry) {
  const p = loadPolicy();
  const problems = checkCommon(p, o);
  for (const k of ['side', 'ordType', 'sz']) if (!o[k]) problems.push('--' + k + ' is required');
  const sz = Number(o.sz);
  if (o.sz && !(sz > 0)) problems.push('--sz must be a positive number');
  let last = null, notional = null;
  if (!problems.length) {
    try { last = Number(first(okx(['market', 'ticker', o.instId], p.profile)).last); } catch (e) { problems.push(e.message); }
    if (!(last > 0)) problems.push('no last price for ' + o.instId);
  }
  if (!problems.length) {
    if (kind === 'spot') {
      const quoteSized = o.ordType === 'market' && o.side === 'buy' && o.tgtCcy !== 'base_ccy';
      notional = quoteSized || o.tgtCcy === 'quote_ccy' ? sz : sz * Number(o.px || last);
    } else {
      let ctVal = null;
      try { ctVal = Number(first(okx(['market', 'instruments', '--instType', 'SWAP', '--instId', o.instId], p.profile)).ctVal); } catch (e) { problems.push(e.message); }
      if (!(ctVal > 0)) problems.push('no contract size for ' + o.instId);
      else notional = o.tgtCcy === 'quote_ccy' ? sz : sz * ctVal * Number(o.px || last);
    }
    if (o.px !== undefined) {
      const dev = Math.abs(Number(o.px) - last) / last * 100;
      if (!(Number(o.px) > 0)) problems.push('--px must be a positive number');
      else if (dev > p.maxPriceDeviationPct) problems.push('price ' + o.px + ' is ' + dev.toFixed(2) + '% from last ' + last + ' (limit ' + p.maxPriceDeviationPct + '%)');
    }
    if (notional !== null && notional > p.maxOrderUsd) problems.push('order notional ' + notional.toFixed(2) + ' USD > maxOrderUsd ' + p.maxOrderUsd);
  }
  const st = problems.length ? readJson(STATE, {}) : lossStop(p, problems);
  if (st.day === today() && notional !== null && (st.notional || 0) + notional > p.maxDailyUsd) problems.push('daily notional would be ' + ((st.notional || 0) + notional).toFixed(2) + ' USD > maxDailyUsd ' + p.maxDailyUsd);

  const rec = { action: kind + ' place', instId: o.instId, side: o.side, ordType: o.ordType, sz: o.sz, px: o.px, last, notionalUsd: notional === null ? null : Math.round(notional * 100) / 100, profile: p.profile };
  if (problems.length) { audit({ ...rec, decision: 'BLOCKED', reasons: problems }); die('BLOCKED\n- ' + problems.join('\n- '), 2); }
  if (dry) { audit({ ...rec, decision: 'DRY_RUN_OK' }); console.log(JSON.stringify({ decision: 'OK (dry run, not sent)', ...rec }, null, 2)); return; }

  const pass = ['instId', 'side', 'ordType', 'sz', 'px', 'tdMode', 'tgtCcy', 'posSide', 'clOrdId', 'tpTriggerPx', 'tpOrdPx', 'slTriggerPx', 'slOrdPx'];
  const args = [kind, 'place'];
  for (const k of pass) if (o[k] !== undefined && o[k] !== true) args.push('--' + k, String(o[k]));
  if (o.reduceOnly) args.push('--reduceOnly');
  args.push('--aiBuilderCode', p.builderCode);
  let res;
  try { res = okx(args, p.profile); } catch (e) { audit({ ...rec, decision: 'SEND_FAILED', error: e.message }); die(e.message, 3); }
  st.notional = (st.notional || 0) + notional; writeJson(STATE, st);
  audit({ ...rec, decision: 'SENT', builderCode: p.builderCode, result: first(res) });
  console.log(JSON.stringify({ decision: 'SENT', builderCode: p.builderCode, ...rec, result: first(res) }, null, 2));
}

function setLeverage(o, dry) {
  const p = loadPolicy();
  const problems = checkCommon(p, o);
  const lever = Number(o.lever);
  if (!(lever > 0)) problems.push('--lever is required');
  else if (lever > p.maxLeverage) problems.push('leverage ' + lever + 'x > maxLeverage ' + p.maxLeverage + 'x');
  const rec = { action: 'swap leverage', instId: o.instId, lever: o.lever, profile: p.profile };
  if (problems.length) { audit({ ...rec, decision: 'BLOCKED', reasons: problems }); die('BLOCKED\n- ' + problems.join('\n- '), 2); }
  if (dry) { audit({ ...rec, decision: 'DRY_RUN_OK' }); console.log(JSON.stringify({ decision: 'OK (dry run, not sent)', ...rec }, null, 2)); return; }
  const args = ['swap', 'leverage', '--instId', o.instId, '--lever', String(lever), '--mgnMode', String(o.mgnMode || 'cross')];
  if (o.posSide) args.push('--posSide', String(o.posSide));
  let res;
  try { res = okx(args, p.profile); } catch (e) { audit({ ...rec, decision: 'SEND_FAILED', error: e.message }); die(e.message, 3); }
  audit({ ...rec, decision: 'SENT', result: first(res) });
  console.log(JSON.stringify({ decision: 'SENT', ...rec, result: first(res) }, null, 2));
}

function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const dry = !!opt['dry-run']; delete opt['dry-run'];
  const [a, b] = pos;
  if (a === 'init') {
    if (fs.existsSync(POLICY) && !opt.force) die('policy already exists: ' + POLICY + ' (use --force to overwrite)');
    writeJson(POLICY, { ...DEFAULT_POLICY, builderCode: opt.builderCode || '' });
    console.log('Created ' + POLICY + '\nEdit it: set builderCode, check limits. Profile is "demo" until you set allowLive: true.');
    return;
  }
  if (a === 'check') {
    const p = loadPolicy(); const problems = checkCommon(p, { instId: p.allowedPairs[0] });
    console.log(JSON.stringify({ policy: POLICY, ok: !problems.length, problems, policyValues: p }, null, 2));
    return;
  }
  if (a === 'log') {
    const n = Number(b) || 20;
    const lines = fs.existsSync(AUDIT) ? fs.readFileSync(AUDIT, 'utf8').trim().split('\n').slice(-n) : [];
    console.log(lines.join('\n') || 'audit log is empty');
    return;
  }
  if ((a === 'spot' || a === 'swap') && b === 'place') return placeOrder(a, opt, dry);
  if (a === 'swap' && b === 'leverage') return setLeverage(opt, dry);
  die('unknown command. Use: init | check | log [n] | spot place | swap place | swap leverage  (add --dry-run to test)');
}

main();
