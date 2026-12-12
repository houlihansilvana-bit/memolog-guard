#!/usr/bin/env node
// Memolog Guard v0.3.1: limits between an AI agent and the OKX Trade CLI.
// Every order-producing command goes through policy checks, gets the AI Builder Code, and is written to an audit log.
// Usage: mguard init | mguard check | mguard spot place ... | mguard swap place ... | mguard swap leverage ... | mguard log [n]
// Add --dry-run to see the decision without sending the order.
// v0.2 (red-team fixes): instrument type bound to the route, tgtCcy only on spot market orders, lock + reserve against
// parallel orders, demo/live forced by flag and OKX_* env stripped, closing orders always allowed, strict argument parsing,
// exchange rejections (sCode) logged as REJECTED, dev-only env overrides.
// v0.3: loss baseline at the first call of the UTC day, open exposure cap, current leverage checked before swap orders.
// v0.3.1 (red-team fixes): reduceOnly counts as closing only against a real open position, unknown send results keep the
// daily reservation, owner-checked lock, strict numbers in OKX replies, allowed flags per command, policy key check.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DEV = process.env.MGUARD_DEV === '1';                     // test mode only: allows MGUARD_HOME and OKX_BIN overrides
const HOME = (DEV && process.env.MGUARD_HOME) || path.join(os.homedir(), '.memolog-guard');
const POLICY = path.join(HOME, 'policy.json');
const AUDIT = path.join(HOME, 'audit.jsonl');
const STATE = path.join(HOME, 'state.json');
const LOCK = path.join(HOME, 'lock');
const WIN = process.platform === 'win32';
const SAFE = /^[A-Za-z0-9._:-]+$/;                                // every value passed to okx must look like this
const NUM = /^(?:\d+|\d*\.\d+)$/;                                 // plain positive decimals only (no 0x10, no 1e3)

const DEFAULT_POLICY = {
  builderCode: '',            // OKX AI Builder Code (1-16 letters/digits). Orders are refused without it.
  profile: 'demo',            // OKX CLI profile from ~/.okx/config.toml
  allowLive: false,           // false = every call is forced to demo trading with --demo
  allowedPairs: ['BTC-USDT', 'ETH-USDT', 'SOL-USDT', 'BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP'],
  maxOrderUsd: 50,            // max notional of one opening order, USD
  maxDailyUsd: 200,           // max total notional of opening orders per UTC day, USD
  maxLeverage: 3,             // max leverage for swaps
  maxPriceDeviationPct: 3,    // limit price may differ from the last price by at most this %
  dailyLossStopUsd: 30,       // no new opening orders after equity fell this much since the first mguard call of the UTC day
  maxOpenNotionalUsd: 500,    // max total open exposure: swap positions + spot holdings of allowedPairs bases, USD
  countSpotHoldings: true,    // false = spot coins already on the account (long-term holdings, demo starter coins) do not count as exposure
};

function die(msg, code) { process.stderr.write('mguard: ' + msg + '\n'); process.exit(code || 1); }
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJson(f, v) {          // atomic: write a temp file, then rename
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n');
  fs.renameSync(tmp, f);
}
function audit(rec) { fs.mkdirSync(HOME, { recursive: true }); fs.appendFileSync(AUDIT, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n'); }
function today() { return new Date().toISOString().slice(0, 10); }
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// one order at a time: parallel calls wait for the lock. The lock holds a random token: only its owner removes it,
// the owner refreshes it before every okx call, and a lock untouched for 5 minutes (longer than any order) counts as stale.
let LOCK_TOKEN = null;
function touchLock() { if (LOCK_TOKEN) try { const t = new Date(); fs.utimesSync(LOCK, t, t); } catch (e) { /* ok */ } }
function withLock(fn) {
  fs.mkdirSync(HOME, { recursive: true });
  const token = process.pid + '-' + Math.random().toString(36).slice(2);
  let fd = null;
  for (let i = 0; i < 300 && fd === null; i++) {
    try { fd = fs.openSync(LOCK, 'wx'); fs.writeSync(fd, token); }
    catch (e) {
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 300000) fs.unlinkSync(LOCK); } catch (e2) { /* gone */ }
      sleep(100);
    }
  }
  if (fd === null) die('another mguard order is still running (lock busy), try again', 4);
  LOCK_TOKEN = token;
  const release = () => {
    try { fs.closeSync(fd); } catch (e) { /* ok */ }
    try { if (fs.readFileSync(LOCK, 'utf8') === token) fs.unlinkSync(LOCK); } catch (e) { /* ok */ }
    LOCK_TOKEN = null;
  };
  process.on('exit', release);          // die() calls process.exit inside fn, so release on exit too
  try { return fn(); } finally { release(); process.removeListener('exit', release); }
}

const BOOL = new Set(['reduceOnly', 'dry-run', 'force']);
// flags each command accepts (profile, aiBuilderCode, tag, demo, live get their own message from checkCommon)
const POLICY_FLAGS = ['profile', 'aiBuilderCode', 'tag', 'demo', 'live'];
const ALLOWED = {
  'spot place': ['instId', 'side', 'ordType', 'sz', 'px', 'tgtCcy'],
  'swap place': ['instId', 'side', 'ordType', 'sz', 'px', 'tdMode', 'posSide', 'reduceOnly'],
  'swap leverage': ['instId', 'lever', 'mgnMode', 'posSide'],
};
function unknownFlags(cmd, o) { return Object.keys(o).filter(k => !ALLOWED[cmd].includes(k) && !POLICY_FLAGS.includes(k)).map(k => '--' + k + ' is not supported by mguard ' + cmd + ' (nothing was sent)'); }
const ORD_TYPES = ['market', 'limit', 'post_only', 'fok', 'ioc'];
function parseArgs(argv) {
  const pos = [], opt = {}, bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (k in opt) bad.push('--' + k + ' given twice');
    if (BOOL.has(k)) {
      const n = argv[i + 1];
      if (n === 'true' || n === 'false') { opt[k] = n === 'true'; i++; } else opt[k] = true;
      continue;
    }
    const n = argv[i + 1];
    if (n === undefined) { bad.push('--' + k + ' needs a value'); continue; }
    opt[k] = n; i++;
  }
  return { pos, opt, bad };
}

let OKX_PATH = null;
function okxPath() {                // absolute path, so cmd.exe never runs an okx.cmd from the current folder
  if (OKX_PATH) return OKX_PATH;
  if (DEV && process.env.OKX_BIN) return (OKX_PATH = process.env.OKX_BIN);
  if (!WIN) return (OKX_PATH = 'okx');
  try { OKX_PATH = execFileSync('where.exe', ['okx.cmd'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); } catch (e) { /* not found */ }
  if (!OKX_PATH || !/okx\.cmd$/i.test(OKX_PATH)) die('OKX Trade CLI (okx.cmd) not found. Install: npm i -g @okx_ai/okx-trade-cli');
  return OKX_PATH;
}
function childEnv() { const e = { ...process.env }; for (const k of Object.keys(e)) if (/^OKX_/i.test(k)) delete e[k]; return e; }

function okx(args, p) {
  const full = args.concat(['--json', '--profile', p.profile, p.allowLive ? '--live' : '--demo']);
  for (const x of full) if (!SAFE.test(String(x))) throw new Error('unsafe value: ' + JSON.stringify(x));
  const bin = okxPath();
  touchLock();
  const useShell = WIN && !(DEV && process.env.OKX_BIN);
  let out;
  try {
    out = useShell
      ? execFileSync('"' + bin + '"', full, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, shell: true, env: childEnv(), cwd: os.homedir() })
      : execFileSync(bin, full, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, env: childEnv() });
  } catch (e) {
    const err = new Error('okx ' + args.slice(0, 2).join(' ') + ' failed: ' + String((e.stderr || e.message || '')).trim().slice(0, 300));
    try { err.okxResult = JSON.parse(e.stdout); } catch (e2) { /* no JSON on stdout */ }   // the real CLI prints sCode errors to stdout and exits 1
    throw err;
  }
  try { return JSON.parse(out); } catch (e) { throw new Error('okx ' + args.slice(0, 2).join(' ') + ' returned non-JSON'); }
}
// strict number from an OKX reply: a non-empty numeric string or a number, never '' or null
function num(v) { return (typeof v === 'number' || (typeof v === 'string' && /^-?(?:\d+|\d*\.\d+)(?:[eE][-+]?\d+)?$/.test(v))) ? Number(v) : NaN; }
const first = r => (Array.isArray(r) ? r[0] : (r && Array.isArray(r.data) ? r.data[0] : r)) || {};

function loadPolicy() {
  const p = readJson(POLICY, null);
  if (!p) die('no policy. Run: mguard init');
  const q = { ...DEFAULT_POLICY, ...p };
  const bad = [];
  for (const k of Object.keys(p)) if (!(k in DEFAULT_POLICY)) bad.push('unknown key ' + k + ' (typo?)');
  for (const k of ['maxOrderUsd', 'maxDailyUsd', 'maxLeverage', 'maxPriceDeviationPct', 'dailyLossStopUsd', 'maxOpenNotionalUsd'])
    if (!(typeof q[k] === 'number' && q[k] > 0)) bad.push(k + ' must be a positive number');
  if (!Array.isArray(q.allowedPairs) || !q.allowedPairs.every(x => SAFE.test(String(x)))) bad.push('allowedPairs must be a list of instrument IDs');
  if (typeof q.allowLive !== 'boolean') bad.push('allowLive must be true or false');
  if (typeof q.countSpotHoldings !== 'boolean') bad.push('countSpotHoldings must be true or false');
  if (!SAFE.test(String(q.profile))) bad.push('profile is invalid');
  if (bad.length) die('policy error in ' + POLICY + ':\n- ' + bad.join('\n- '));
  return q;
}

function checkCommon(p, o, kind) {
  const problems = [];
  if (!/^[A-Za-z0-9]{1,16}$/.test(String(p.builderCode || ''))) problems.push('builderCode missing or invalid in ' + POLICY + ' (1-16 letters/digits)');
  for (const k of ['profile', 'aiBuilderCode', 'tag', 'demo', 'live']) if (o[k] !== undefined) problems.push('--' + k + ' is set by the policy, not by the caller');
  if (!o.instId) problems.push('--instId is required');
  else {
    if (!p.allowedPairs.includes(String(o.instId))) problems.push(o.instId + ' is not in allowedPairs');
    const isSwap = /-SWAP$/.test(String(o.instId));
    if (kind === 'spot' && (isSwap || !/^[A-Z0-9]+-[A-Z0-9]+$/.test(String(o.instId)))) problems.push(o.instId + ' is not a spot pair: use the matching route');
    else if (kind === 'spot' && !/-(USDT|USDC)$/.test(String(o.instId))) problems.push(o.instId + ': only USDT or USDC quoted spot pairs are supported (limits are in USD)');
    if (kind === 'swap' && !isSwap) problems.push(o.instId + ' is not a perpetual swap (must end with -SWAP)');
  }
  return problems;
}

// open exposure in USD: all swap positions (|notionalUsd|) + spot holdings of the base coins in allowedPairs (eqUsd)
function openExposure(p, bal, problems) {
  let pos;
  try { pos = okx(['account', 'positions', '--instType', 'SWAP'], p); } catch (e) { problems.push('cannot read open positions: ' + e.message); return null; }
  if (!Array.isArray(pos)) { problems.push('open positions reply is not a list'); return null; }
  let total = 0;
  for (const x of pos) {
    const q = num(x.pos);
    if (!Number.isFinite(q)) { problems.push('position ' + x.instId + ' has no size'); return null; }
    if (q === 0) continue;
    const v = Math.abs(num(x.notionalUsd));
    if (!(v > 0)) { problems.push('position ' + x.instId + ' has no notionalUsd'); return null; }
    total += v;
  }
  if (p.countSpotHoldings && !Array.isArray(bal.details)) { problems.push('balance reply has no coin list'); return null; }
  const bases = new Set(p.allowedPairs.filter(x => !/-SWAP$/.test(x)).map(x => x.split('-')[0]).filter(c => c !== 'USDT' && c !== 'USDC'));
  for (const d of p.countSpotHoldings && Array.isArray(bal.details) ? bal.details : []) {
    if (!bases.has(d.ccy)) continue;
    const v = num(d.eqUsd);
    if (!Number.isFinite(v)) { problems.push('balance of ' + d.ccy + ' has no eqUsd'); return null; }
    total += Math.max(0, v);
  }
  return total;
}

function placeOrder(kind, o, dry) {
  const p = loadPolicy();
  const problems = unknownFlags(kind + ' place', o).concat(checkCommon(p, o, kind));
  if (o.ordType !== undefined && !ORD_TYPES.includes(o.ordType)) problems.push('--ordType must be one of ' + ORD_TYPES.join(', '));
  if (kind === 'swap' && o.tdMode !== undefined && !['cross', 'isolated'].includes(o.tdMode)) problems.push('--tdMode must be cross or isolated');
  if (kind === 'swap' && o.posSide !== undefined && !['long', 'short', 'net'].includes(o.posSide)) problems.push('--posSide must be long, short or net');
  for (const k of ['side', 'ordType', 'sz']) if (o[k] === undefined) problems.push('--' + k + ' is required');
  if (o.side !== undefined && !['buy', 'sell'].includes(o.side)) problems.push('--side must be buy or sell');
  if (o.sz !== undefined && !(NUM.test(String(o.sz)) && Number(o.sz) > 0)) problems.push('--sz must be a plain positive number');
  if (o.px !== undefined && !(NUM.test(String(o.px)) && Number(o.px) > 0)) problems.push('--px must be a plain positive number');
  const market = o.ordType === 'market';
  if (o.ordType !== undefined && !market && o.px === undefined) problems.push('--px is required for ' + o.ordType + ' orders');
  if (market && o.px !== undefined) problems.push('--px is not allowed on market orders');
  if (o.tgtCcy !== undefined && !(kind === 'spot' && market)) problems.push('--tgtCcy is only allowed on spot market orders');
  if (o.tgtCcy !== undefined && !['base_ccy', 'quote_ccy'].includes(o.tgtCcy)) problems.push('--tgtCcy must be base_ccy or quote_ccy');
  if (o.reduceOnly && kind !== 'swap') problems.push('--reduceOnly is only for swaps');
  // closing orders: a spot sell, or a swap reduceOnly that really reduces an open position (checked below against
  // the account). They are never blocked by the size, daily, exposure or leverage limits or the loss stop.
  // In long/short (hedge) mode OKX ignores reduceOnly, so the flag alone never makes an order "closing".
  let closing = kind === 'spot' && o.side === 'sell';
  const tgtCcy = kind === 'spot' && market ? (o.tgtCcy || (o.side === 'buy' ? 'quote_ccy' : 'base_ccy')) : undefined;

  return withLock(() => {
    const sz = Number(o.sz);
    let last = null, notional = null;
    if (!problems.length && kind === 'swap' && o.reduceOnly === true) {
      let pos = null;
      try { pos = okx(['account', 'positions', '--instType', 'SWAP'], p); } catch (e) { problems.push('cannot read open positions: ' + e.message); }
      if (Array.isArray(pos)) {
        const want = o.posSide === 'long' || o.posSide === 'short' ? o.posSide : 'net';
        const reduces = pos.some(x => {
          if (x.instId !== o.instId || (x.posSide || 'net') !== want) return false;
          const q = num(x.pos);
          if (!Number.isFinite(q) || q === 0) return false;
          if (want === 'long') return o.side === 'sell' && Math.abs(q) >= sz;
          if (want === 'short') return o.side === 'buy' && Math.abs(q) >= sz;
          return ((q > 0 && o.side === 'sell') || (q < 0 && o.side === 'buy')) && Math.abs(q) >= sz;
        });
        if (reduces) closing = true;
        else problems.push('--reduceOnly but there is no open ' + o.instId + ' position (' + want + ') of at least ' + o.sz + ' contracts that this ' + o.side + ' would reduce');
      } else if (!problems.length) problems.push('open positions reply is not a list');
    }
    if (!problems.length) {
      try { last = Number(first(okx(['market', 'ticker', o.instId], p)).last); } catch (e) { problems.push(e.message); }
      if (!(last > 0)) problems.push('no last price for ' + o.instId);
    }
    if (!problems.length) {
      if (kind === 'spot') notional = tgtCcy === 'quote_ccy' ? sz : sz * Number(market ? last : o.px);
      else {
        let inst = {};
        try { inst = first(okx(['market', 'instruments', '--instType', 'SWAP', '--instId', o.instId], p)); } catch (e) { problems.push(e.message); }
        const ctVal = Number(inst.ctVal);
        if (inst.instType && inst.instType !== 'SWAP') problems.push(o.instId + ' is ' + inst.instType + ', not SWAP');
        if (inst.ctType && inst.ctType !== 'linear') problems.push('only USDT-margined (linear) swaps are supported');
        if (!(ctVal > 0)) problems.push('no contract size for ' + o.instId);
        else notional = sz * ctVal * Number(market ? last : o.px);
      }
      if (o.px !== undefined) {
        const dev = Math.abs(Number(o.px) - last) / last * 100;
        if (dev > p.maxPriceDeviationPct) problems.push('price ' + o.px + ' is ' + dev.toFixed(2) + '% from last ' + last + ' (limit ' + p.maxPriceDeviationPct + '%)');
      }
      if (!closing && notional !== null && notional > p.maxOrderUsd) problems.push('order notional ' + notional.toFixed(2) + ' USD > maxOrderUsd ' + p.maxOrderUsd);
    }
    const st = readJson(STATE, {});
    if (st.day !== today()) { st.day = today(); st.startEq = null; st.notional = 0; }
    let exposure = null;
    if (!problems.length && !closing) {
      let bal = null;
      try { bal = first(okx(['account', 'balance'], p)); } catch (e) { problems.push('cannot read account equity: ' + e.message); }
      const eq = bal ? num(bal.totalEq) : NaN;
      if (eq > 0) {
        if (st.startEq === null) { st.startEq = eq; writeJson(STATE, st); }   // baseline = first equity seen today, kept even if this order is blocked
        const drop = st.startEq - eq;
        if (drop >= p.dailyLossStopUsd) problems.push('daily loss stop: equity down ' + drop.toFixed(2) + ' USD today (limit ' + p.dailyLossStopUsd + '). Closing orders still work.');
      } else if (!problems.length) problems.push('account equity is missing or zero: cannot check the loss stop');
      if (notional !== null && (st.notional || 0) + notional > p.maxDailyUsd) problems.push('daily notional would be ' + ((st.notional || 0) + notional).toFixed(2) + ' USD > maxDailyUsd ' + p.maxDailyUsd);
      if (bal && notional !== null) {
        exposure = openExposure(p, bal, problems);
        if (exposure !== null && exposure + notional > p.maxOpenNotionalUsd) problems.push('open exposure would be ' + (exposure + notional).toFixed(2) + ' USD > maxOpenNotionalUsd ' + p.maxOpenNotionalUsd + ' (swap positions + spot holdings). Closing orders still work.');
      }
      if (kind === 'swap' && !problems.length) {
        const mgnMode = o.tdMode || 'cross';
        let lev = [];
        try { lev = okx(['swap', 'get-leverage', '--instId', o.instId, '--mgnMode', mgnMode], p); } catch (e) { problems.push('cannot read current leverage: ' + e.message); }
        const rows = (Array.isArray(lev) ? lev : []).filter(r => !o.posSide || !r.posSide || r.posSide === 'net' || r.posSide === o.posSide);
        const cur = Math.max(...rows.map(r => Number(r.lever)).filter(Number.isFinite));
        if (!problems.length && !(cur > 0)) problems.push('current leverage for ' + o.instId + ' is unknown');
        else if (cur > p.maxLeverage) problems.push('current leverage on ' + o.instId + ' is ' + cur + 'x > maxLeverage ' + p.maxLeverage + 'x. Lower it first: mguard swap leverage --instId ' + o.instId + ' --lever ' + p.maxLeverage + ' --mgnMode ' + mgnMode);
      }
    }

    const rec = { action: kind + ' place', instId: o.instId, side: o.side, ordType: o.ordType, sz: o.sz, px: o.px, tgtCcy, reduceOnly: !!o.reduceOnly, closing, last, notionalUsd: notional === null ? null : Math.round(notional * 100) / 100, openExposureUsd: exposure === null ? undefined : Math.round(exposure * 100) / 100, profile: p.profile, mode: p.allowLive ? 'live' : 'demo' };
    if (problems.length) { audit({ ...rec, decision: 'BLOCKED', reasons: problems }); die('BLOCKED\n- ' + problems.join('\n- '), 2); }
    if (dry) { audit({ ...rec, decision: 'DRY_RUN_OK' }); console.log(JSON.stringify({ decision: 'OK (dry run, not sent)', ...rec }, null, 2)); return; }

    if (!closing) { st.notional = (st.notional || 0) + notional; writeJson(STATE, st); }   // reserve before sending
    const clOrdId = 'mg' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const args = [kind, 'place', '--instId', o.instId, '--side', o.side, '--ordType', o.ordType, '--sz', String(o.sz), '--clOrdId', clOrdId];
    if (o.px !== undefined) args.push('--px', String(o.px));
    if (tgtCcy) args.push('--tgtCcy', tgtCcy);
    if (kind === 'spot') args.push('--tdMode', 'cash');
    for (const k of ['tdMode', 'posSide']) if (kind === 'swap' && o[k] !== undefined) args.push('--' + k, String(o[k]));
    if (o.reduceOnly === true) args.push('--reduceOnly');
    args.push('--aiBuilderCode', p.builderCode);
    let res;
    const undo = () => { if (!closing) { const s = readJson(STATE, st); if (s.day === st.day) { s.notional = Math.max(0, (s.notional || 0) - notional); writeJson(STATE, s); } } };
    try { res = okx(args, p); } catch (e) {
      const fr = first(e.okxResult);
      if (fr.sCode !== undefined && String(fr.sCode) !== '0') { undo(); audit({ ...rec, clOrdId, decision: 'REJECTED', result: fr }); die('OKX rejected the order: ' + (fr.sMsg || fr.sCode), 3); }
      // unknown result (timeout, dropped reply): the order may be live, so the daily reservation is kept
      audit({ ...rec, clOrdId, decision: 'UNKNOWN', error: e.message });
      die('order status UNKNOWN (' + e.message + '). It may have reached OKX: check open orders and fills for clOrdId ' + clOrdId + ' before retrying. The amount stays counted in today\'s limit.', 3);
    }
    const r = first(res);
    if (r.sCode !== undefined && String(r.sCode) !== '0') { undo(); audit({ ...rec, clOrdId, decision: 'REJECTED', result: r }); die('OKX rejected the order: ' + (r.sMsg || r.sCode), 3); }
    audit({ ...rec, clOrdId, decision: 'SENT', builderCode: p.builderCode, result: r });
    console.log(JSON.stringify({ decision: 'SENT', builderCode: p.builderCode, clOrdId, ...rec, result: r }, null, 2));
  });
}

function setLeverage(o, dry) {
  const p = loadPolicy();
  const problems = unknownFlags('swap leverage', o).concat(checkCommon(p, o, 'swap'));
  if (o.posSide !== undefined && !['long', 'short', 'net'].includes(o.posSide)) problems.push('--posSide must be long, short or net');
  if (!(NUM.test(String(o.lever)) && Number(o.lever) > 0)) problems.push('--lever must be a plain positive number');
  else if (Number(o.lever) > p.maxLeverage) problems.push('leverage ' + o.lever + 'x > maxLeverage ' + p.maxLeverage + 'x');
  const mgnMode = o.mgnMode || 'cross';
  if (!['cross', 'isolated'].includes(mgnMode)) problems.push('--mgnMode must be cross or isolated');
  const rec = { action: 'swap leverage', instId: o.instId, lever: o.lever, mgnMode, profile: p.profile, mode: p.allowLive ? 'live' : 'demo' };
  if (problems.length) { audit({ ...rec, decision: 'BLOCKED', reasons: problems }); die('BLOCKED\n- ' + problems.join('\n- '), 2); }
  if (dry) { audit({ ...rec, decision: 'DRY_RUN_OK' }); console.log(JSON.stringify({ decision: 'OK (dry run, not sent)', ...rec }, null, 2)); return; }
  const args = ['swap', 'leverage', '--instId', o.instId, '--lever', String(o.lever), '--mgnMode', mgnMode];
  if (o.posSide) args.push('--posSide', String(o.posSide));
  let res;
  try { res = okx(args, p); } catch (e) { audit({ ...rec, decision: 'SEND_FAILED', error: e.message }); die(e.message, 3); }
  audit({ ...rec, decision: 'SENT', result: first(res) });
  console.log(JSON.stringify({ decision: 'SENT', ...rec, result: first(res) }, null, 2));
}

function main() {
  const { pos, opt, bad } = parseArgs(process.argv.slice(2));
  if (bad.length) die('bad arguments:\n- ' + bad.join('\n- '));
  const dry = opt['dry-run'] === true; delete opt['dry-run'];
  const [a, b] = pos;
  if (a === 'init') {
    if (fs.existsSync(POLICY) && !opt.force) die('policy already exists: ' + POLICY + ' (use --force to overwrite)');
    if (opt.builderCode !== undefined && !/^[A-Za-z0-9]{1,16}$/.test(String(opt.builderCode))) die('--builderCode must be 1-16 letters/digits');
    writeJson(POLICY, { ...DEFAULT_POLICY, builderCode: opt.builderCode || '' });
    console.log('Created ' + POLICY + '\nEdit it: set builderCode, check limits. Every call runs in demo trading until you set allowLive: true.');
    return;
  }
  if (a === 'check') {
    const p = loadPolicy(); const problems = checkCommon(p, { instId: p.allowedPairs[0] }, /-SWAP$/.test(p.allowedPairs[0]) ? 'swap' : 'spot');
    let cli = null;
    try { cli = execFileSync(WIN ? 'cmd.exe' : okxPath(), WIN ? ['/c', okxPath(), '--version'] : ['--version'], { encoding: 'utf8', env: childEnv() }).trim(); } catch (e) { problems.push('OKX Trade CLI not found or not working'); }
    const v = (String(cli).match(/(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number);
    if (v.length && (v[0] < 1 || (v[0] === 1 && (v[1] < 4 || (v[1] === 4 && v[2] < 4))))) problems.push('OKX Trade CLI ' + v.join('.') + ' is too old: need 1.4.4+ for --aiBuilderCode');
    // also fixes today's loss baseline (run it from cron just after 00:00 UTC) and shows open exposure
    let equity = null, exposure = null, baseline = null;
    if (cli) withLock(() => {
      let bal = null;
      try { bal = first(okx(['account', 'balance'], p)); } catch (e) { problems.push('cannot read account equity: ' + e.message); }
      equity = bal ? num(bal.totalEq) : null;
      if (equity > 0) {
        const st = readJson(STATE, {});
        if (st.day !== today()) { st.day = today(); st.startEq = null; st.notional = 0; }
        if (st.startEq === null) { st.startEq = equity; writeJson(STATE, st); }
        baseline = st.startEq;
        exposure = openExposure(p, bal, problems);
      } else if (bal) problems.push('account equity is missing or zero: the loss stop cannot work until the account is funded');
    });
    if (DEV) problems.push('MGUARD_DEV=1 is set: test overrides (MGUARD_HOME, OKX_BIN) are active. Unset it for real use.');
    console.log(JSON.stringify({ policy: POLICY, mode: p.allowLive ? 'live' : 'demo', builderCode: p.builderCode || null, okxCli: cli, equityUsd: equity, todayBaselineUsd: baseline, openExposureUsd: exposure === null ? null : Math.round(exposure * 100) / 100, maxOpenNotionalUsd: p.maxOpenNotionalUsd, ok: !problems.length, problems }, null, 2));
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
