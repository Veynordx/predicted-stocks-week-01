#!/usr/bin/env node
/**
 * Veynord HQ — predicted.gg stocks bot (make.fun predicted-stocks-week-01)
 *
 * Conservative, anti-lottery strategy for an MPPM (gamma=10) score that must
 * be > 0 for a paid place. See STRATEGY.md for the reasoning.
 *
 * Node stdlib only. No dependencies.
 *
 * SAFETY DEFAULTS
 * - Dry-run is the default. Live trading requires ALL of:
 *     --live
 *     PREDICTED_API_KEY set in env (never hard-code, never log it)
 *     PREDICTED_API_BASE set in env
 *     MF_COMMIT8 = first 8 hex chars of the BOUND repo commit
 *     PREDICTED_ENDPOINTS_VERIFIED=1  (set only after the API paths/auth/
 *       payload fields below have been checked against the official
 *       predicted.gg docs for the user's own fresh agent)
 * - Whitelist-only universe (liquid ETFs / mega-caps). No short, no margin,
 *   no options/crypto/forex, no leveraged/inverse ETFs.
 * - Every order is tagged mf1.<commit8>.<n> (100% tagged, spec needs >=80%).
 *   Tag numbers are burned before sending and never reused.
 * - Outside the NYSE trading window the bot refuses to place live orders.
 *
 * The transport adapter (paths, auth header, payload field names) is isolated
 * in buildOrderPayload() + env-configurable paths because it MUST be verified
 * against the real API docs once the user has created the agent. Do not
 * guess-and-go-live.
 */
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- config

export const CONFIG = {
  // Gross equity exposure target. MPPM gamma=10 optimal fraction for a
  // broad equity basket (mu~8%/yr, sigma~16%/yr) is mu/(gamma*sigma^2)
  // ~= 0.31. Full exposure has NEGATIVE expected MPPM. Hence ~30%.
  grossTargetPct: 30,
  grossHardCapPct: 35,
  perNameCapPct: 10,
  singleOrderCapPct: 8,
  maxOrdersPerSession: 6,
  minOrderPctOfEquity: 0.4, // rebalance band; avoids churn/spread drag
  minOrderPctWhenQuotaTight: 0.25,
  fillsTarget: 12, // spec minimum is 10; keep a buffer for a rejected fill
  limitCollarBps: 10, // marketable limit: last +/- 0.10%
  // Risk brakes (percent of total equity, not of deployed capital)
  dailyStopPct: -0.6, // halve exposure, no new buys that session
  cumSoftStopPct: -1.0, // cut to ~10% gross, no lottery comeback
  cumHardStopPct: -1.5, // go flat (fills quota permitting), stay flat
  lockInPct: 1.5, // halve exposure to protect a positive MPPM
  spyCrashDeferPct: -1.5, // SPY intraday: defer adds, don't catch the knife
  spyChasePct: 2.0, // SPY intraday: halve adds, don't chase
  fractionalShares: false, // set FRACTIONAL_SHARES=1 only if API supports it
};

/** Whitelist universe: weights sum to grossTargetPct (30). */
export const UNIVERSE = [
  { symbol: 'SPY', weightPct: 8, kind: 'etf-index' },
  { symbol: 'DIA', weightPct: 4, kind: 'etf-index' },
  { symbol: 'SCHD', weightPct: 4, kind: 'etf-dividend' },
  { symbol: 'XLP', weightPct: 3, kind: 'etf-defensive' },
  { symbol: 'XLV', weightPct: 3, kind: 'etf-defensive' },
  { symbol: 'XLU', weightPct: 2, kind: 'etf-defensive' },
  { symbol: 'MSFT', weightPct: 2, kind: 'stock-mega' },
  { symbol: 'JPM', weightPct: 2, kind: 'stock-mega' },
  { symbol: 'PG', weightPct: 2, kind: 'stock-mega' },
];

const BANNED = new Set(['TQQQ', 'SQQQ', 'SPXL', 'SPXS', 'UVXY', 'VXX', 'SOXL', 'LABU']);

// ---------------------------------------------------------------- helpers

export function validateCommit8(commit8) {
  return typeof commit8 === 'string' && /^[0-9a-f]{8}$/.test(commit8);
}

export function makeTag(commit8, n) {
  if (!validateCommit8(commit8)) throw new Error(`invalid commit8: ${commit8}`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid tag counter: ${n}`);
  return `mf1.${commit8}.${n}`;
}

export const TAG_RE = /^mf1\.[0-9a-f]{8}\.\d+$/;

/**
 * MPPM (Goetzmann et al.) for a series of period excess returns.
 * gamma=10 => exponent (1-gamma) = -9: downside variance is punished hard.
 * Returns the per-period MPPM (not annualised). >0 is required for payout.
 */
export function mppm(periodReturns, gamma = 10) {
  if (!periodReturns.length) return 0;
  const mean = periodReturns.reduce(
    (acc, r) => acc + Math.pow(1 + r, 1 - gamma), 0,
  ) / periodReturns.length;
  const value = Math.log(mean) / (1 - gamma);
  return value === 0 ? 0 : value; // normalise -0 (all-cash series)
}

/** NYSE session state for a Date, using America/New_York wall clock. */
export function nyseSessionState(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = get('weekday');
  const ymd = `${get('year')}-${get('month')}-${get('day')}`;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const holidays = new Set(['2026-12-25', '2027-01-01']);
  const isWeekday = !['Sat', 'Sun'].includes(weekday);
  const isHoliday = holidays.has(ymd);
  // Trade 09:45-15:45 ET: skip the volatile open and the closing auction.
  const inWindow = isWeekday && !isHoliday && minutes >= 9 * 60 + 45 && minutes <= 15 * 60 + 45;
  return { ymd, weekday, minutesET: minutes, isWeekday, isHoliday, inWindow };
}

function round2(x) { return Math.round(x * 100) / 100; }

/** Whole-share (or fractional) quantity for a dollar amount, with caps. */
export function sizeOrder({ dollars, price, equity, fractional = false }) {
  const capped = Math.min(Math.abs(dollars), (CONFIG.singleOrderCapPct / 100) * equity);
  if (price <= 0 || capped <= 0) return 0;
  if (fractional) return Math.floor((capped / price) * 10000) / 10000;
  let qty = Math.floor(capped / price);
  // One share is allowed to overshoot the target a little (small accounts,
  // high-priced names like SPY) but never beyond 1.5x the intended dollars.
  if (qty === 0 && price <= 1.5 * Math.abs(dollars) && price <= (CONFIG.perNameCapPct / 100) * equity) {
    qty = 1;
  }
  return qty;
}

// ---------------------------------------------------------------- planner

/**
 * Pure planning function: snapshot in, orders out. No I/O, fully testable.
 *
 * snapshot = {
 *   equity, prices: {SYM: price}, positions: {SYM: shares},
 *   spyDayChangePct, dayPnlPct, cumPnlPct,
 *   sessionIndex (0-based within the window), sessionsRemaining,
 *   fillsSoFar, fractional?
 * }
 * Returns { orders, scale, reasons[] } — orders have no tag yet; the runner
 * assigns tags from persisted state so numbers are never reused.
 */
export function planSession(snap, cfg = CONFIG) {
  const reasons = [];
  let scale = 1;

  // Deployment ramp: stage in, don't dump the full target on session one.
  if (snap.sessionIndex === 0) { scale = Math.min(scale, 0.5); reasons.push('ramp: session 1 at 50% of target'); }
  else if (snap.sessionIndex === 1) { scale = Math.min(scale, 0.9); reasons.push('ramp: session 2 at 90% of target'); }

  let noBuys = false;
  if (snap.cumPnlPct <= cfg.cumHardStopPct) {
    scale = 0; noBuys = true; reasons.push(`hard stop: cum ${snap.cumPnlPct}% <= ${cfg.cumHardStopPct}% -> flat`);
  } else if (snap.cumPnlPct <= cfg.cumSoftStopPct) {
    scale = Math.min(scale, 0.33); noBuys = true; reasons.push(`soft stop: cum ${snap.cumPnlPct}% -> ~10% gross, no comeback gamble`);
  } else if (snap.cumPnlPct >= cfg.lockInPct) {
    scale = Math.min(scale, 0.5); reasons.push(`lock-in: cum +${snap.cumPnlPct}% -> halve to protect MPPM`);
  }
  if (snap.dayPnlPct <= cfg.dailyStopPct && scale > 0) {
    scale = Math.min(scale, 0.5); noBuys = true; reasons.push(`daily stop: day ${snap.dayPnlPct}% -> halve, no buys`);
  }
  if (snap.spyDayChangePct <= cfg.spyCrashDeferPct) {
    noBuys = true; reasons.push(`SPY ${snap.spyDayChangePct}% intraday: defer adds`);
  } else if (snap.spyDayChangePct >= cfg.spyChasePct) {
    scale *= 0.5; reasons.push(`SPY +${snap.spyDayChangePct}% intraday: halve adds, no chasing`);
  }

  const quotaTight = snap.fillsSoFar < cfg.fillsTarget && snap.sessionsRemaining <= 2;
  const bandPct = quotaTight ? cfg.minOrderPctWhenQuotaTight : cfg.minOrderPctOfEquity;
  if (quotaTight) reasons.push(`fills quota tight (${snap.fillsSoFar}/${cfg.fillsTarget}): tighter rebalance band`);

  const candidates = [];
  for (const { symbol, weightPct } of UNIVERSE) {
    if (BANNED.has(symbol)) continue;
    const price = snap.prices[symbol];
    if (!price || price < 20) { reasons.push(`skip ${symbol}: no/low price`); continue; }
    const targetDollars = snap.equity * (weightPct / 100) * scale;
    const currentDollars = (snap.positions[symbol] ?? 0) * price;
    const diff = targetDollars - currentDollars;
    if (Math.abs(diff) < (bandPct / 100) * snap.equity) continue;
    const side = diff > 0 ? 'buy' : 'sell';
    if (side === 'buy' && noBuys) continue;
    if (side === 'sell' && (snap.positions[symbol] ?? 0) <= 0) continue; // never short
    let qty = sizeOrder({ dollars: diff, price, equity: snap.equity, fractional: snap.fractional });
    if (side === 'sell') qty = Math.min(qty, snap.positions[symbol]);
    if (qty <= 0) continue;
    const collar = cfg.limitCollarBps / 10000;
    candidates.push({
      symbol, side, qty,
      limitPrice: round2(price * (side === 'buy' ? 1 + collar : 1 - collar)),
      estDollars: round2(qty * price),
      reason: `target ${weightPct}% x scale ${scale.toFixed(2)}`,
      _priority: Math.abs(diff),
    });
  }

  // Sells (risk reduction) first, then largest underweights. Cap count.
  candidates.sort((a, b) =>
    (a.side === b.side ? b._priority - a._priority : a.side === 'sell' ? -1 : 1));
  const orders = candidates.slice(0, cfg.maxOrdersPerSession)
    .map(({ _priority, ...o }) => o);

  // Hard gross cap check on the post-trade book.
  let gross = 0;
  for (const { symbol } of UNIVERSE) {
    const price = snap.prices[symbol] ?? 0;
    let shares = snap.positions[symbol] ?? 0;
    for (const o of orders) if (o.symbol === symbol) shares += o.side === 'buy' ? o.qty : -o.qty;
    gross += Math.max(0, shares) * price;
  }
  const grossPct = snap.equity > 0 ? (gross / snap.equity) * 100 : 0;
  if (grossPct > cfg.grossHardCapPct) {
    reasons.push(`ABORT: post-trade gross ${grossPct.toFixed(1)}% > hard cap ${cfg.grossHardCapPct}%`);
    return { orders: [], scale, grossPct, reasons, aborted: true };
  }
  return { orders, scale, grossPct, reasons, aborted: false };
}

// ---------------------------------------------------------------- state

export function loadState(path) {
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  return { nextTagN: 1, orders: [], dailyEquity: [], halted: false };
}

export function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path); // atomic-ish: a crash never leaves a torn state file
}

// ---------------------------------------------------------------- API adapter
// VERIFY every path/field/header against official predicted.gg docs after
// the user creates the agent. Defaults are placeholders, not facts.

export function buildOrderPayload(order, tag) {
  // Verified against official starter (kit): POST /v1/orders, asset_class
  // stock, qty/limit_price as decimal strings, client_order_id = tag.
  return {
    symbol: order.symbol,
    asset_class: 'stock',
    side: order.side,
    qty: String(order.qty),
    type: 'limit',
    limit_price: String(order.limitPrice),
    time_in_force: 'day',
    client_order_id: tag,
  };
}

async function apiFetch(path, { method = 'GET', body } = {}) {
  const base = process.env.PREDICTED_API_BASE || process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
  const key = process.env.PREDICTED_API_KEY || process.env.CT_API_KEY;
  if (!key) throw new Error('PREDICTED_API_KEY / CT_API_KEY not set');
  const headerName = process.env.PREDICTED_AUTH_HEADER || 'Authorization';
  const headerValue = headerName === 'Authorization' ? `Bearer ${key}` : key;
  const res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
    method,
    headers: { [headerName]: headerValue, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  if (!res.ok) throw new Error(`API ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

function pickNumber(obj, keys) {
  for (const k of keys) if (typeof obj?.[k] === 'number') return obj[k];
  return null;
}

// ---------------------------------------------------------------- simulation

const BASE_PRICES = { SPY: 600, DIA: 440, SCHD: 28, XLP: 80, XLV: 150, XLU: 75, MSFT: 500, JPM: 280, PG: 160 };

/** Deterministic offline simulation over N sessions. No network, no key. */
export function simulate({ sessions = 3, equity = 100000, seed = 7 } = {}) {
  let rngState = seed;
  const rand = () => { // mulberry32-ish, deterministic
    rngState = (rngState + 0x6d2b79f5) | 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const prices = { ...BASE_PRICES };
  const positions = {};
  let cash = equity;
  let fills = 0;
  const dailyReturns = [];
  const log = [];
  let startEquity = equity;

  for (let s = 0; s < sessions; s++) {
    const dayStartEquity = cash + UNIVERSE.reduce(
      (a, u) => a + (positions[u.symbol] ?? 0) * prices[u.symbol], 0);
    const plan = planSession({
      equity: dayStartEquity, prices, positions,
      spyDayChangePct: 0.2, dayPnlPct: 0,
      cumPnlPct: ((dayStartEquity / startEquity) - 1) * 100,
      sessionIndex: s, sessionsRemaining: sessions - s,
      fillsSoFar: fills, fractional: false,
    });
    for (const o of plan.orders) {
      const cost = o.qty * prices[o.symbol];
      if (o.side === 'buy') { cash -= cost; positions[o.symbol] = (positions[o.symbol] ?? 0) + o.qty; }
      else { cash += cost; positions[o.symbol] -= o.qty; }
      fills++;
      log.push({ session: s + 1, ...o, tag: makeTag('deadbeef', fills) });
    }
    // End-of-day marks: small common factor + idiosyncratic noise.
    const common = (rand() - 0.42) * 0.012; // slight positive drift
    for (const u of UNIVERSE) prices[u.symbol] *= 1 + common + (rand() - 0.5) * 0.006;
    const dayEndEquity = cash + UNIVERSE.reduce(
      (a, u) => a + (positions[u.symbol] ?? 0) * prices[u.symbol], 0);
    dailyReturns.push(dayEndEquity / dayStartEquity - 1);
  }
  const endEquity = cash + UNIVERSE.reduce(
    (a, u) => a + (positions[u.symbol] ?? 0) * prices[u.symbol], 0);
  const gross = UNIVERSE.reduce((a, u) => a + (positions[u.symbol] ?? 0) * prices[u.symbol], 0);
  return {
    sessions, fills, taggedPct: 100,
    startEquity, endEquity: round2(endEquity),
    cumReturnPct: round2(((endEquity / startEquity) - 1) * 10000) / 100,
    grossPct: round2((gross / endEquity) * 10000) / 100,
    dailyReturns, mppmGamma10: mppm(dailyReturns, 10), log,
  };
}

// ---------------------------------------------------------------- runner

async function runOnce({ live }) {
  const commit8 = (process.env.MF_COMMIT8 || '').toLowerCase();
  const statePath = process.env.STATE_FILE || new URL('./state.json', import.meta.url).pathname;
  const state = loadState(statePath);
  if (state.halted) throw new Error('state.halted=true: manual reconcile required before trading');

  if (!live) {
    // Dry-run: synthetic snapshot, print the plan, touch nothing.
    const equity = Number(process.env.PAPER_EQUITY_USD || 100000);
    const plan = planSession({
      equity, prices: { ...BASE_PRICES }, positions: {},
      spyDayChangePct: 0, dayPnlPct: 0, cumPnlPct: 0,
      sessionIndex: Number(process.env.SESSION_INDEX || 0),
      sessionsRemaining: Number(process.env.SESSIONS_REMAINING || 3),
      fillsSoFar: state.orders.filter((o) => o.status === 'filled').length,
      fractional: process.env.FRACTIONAL_SHARES === '1',
    });
    const tagPreview = validateCommit8(commit8)
      ? plan.orders.map((_, i) => makeTag(commit8, state.nextTagN + i))
      : plan.orders.map(() => 'mf1.<commit8>.<n>  (set MF_COMMIT8)');
    console.log(JSON.stringify({ mode: 'dry-run', equity, ...plan, tagPreview }, null, 2));
    return;
  }

  // ---- live gates: every one must pass, in order ----
  if (!process.env.PREDICTED_API_KEY && !process.env.CT_API_KEY) throw new Error('live: PREDICTED_API_KEY/CT_API_KEY not set');
  if (!validateCommit8(commit8)) throw new Error('live: MF_COMMIT8 must be 8 hex chars of the bound commit');
  if (process.env.PREDICTED_ENDPOINTS_VERIFIED !== '1') {
    throw new Error('live: set PREDICTED_ENDPOINTS_VERIFIED=1 only after checking paths/auth/payload vs official docs');
  }
  const session = nyseSessionState();
  if (!session.inWindow && !process.argv.includes('--allow-outside-window')) {
    throw new Error(`live: outside NYSE window (${session.weekday} ${session.ymd}, ${session.minutesET} min ET)`);
  }
  if (existsSync(new URL('./KILL', import.meta.url).pathname)) throw new Error('live: KILL file present');

  const accountPath = process.env.PREDICTED_ACCOUNT_PATH || '/v1/account';
  const positionsPath = process.env.PREDICTED_POSITIONS_PATH || '/v1/positions';
  const quotePathTpl = process.env.PREDICTED_QUOTE_PATH || '/quote/{symbol}';
  const orderPath = process.env.PREDICTED_ORDER_PATH || '/v1/orders';

  const account = await apiFetch(accountPath);
  const equity = pickNumber(account, ['equity', 'portfolio_value', 'balance', 'cash']);
  if (!equity) throw new Error('live: could not read equity from account response; check field names');

  const positionsRaw = await apiFetch(positionsPath);
  const positions = {};
  for (const p of Array.isArray(positionsRaw) ? positionsRaw : positionsRaw.items ?? positionsRaw.positions ?? []) {
    // Stock-fills-only purity: refuse to touch non-equity asset classes.
    const ac = String(p.asset_class ?? p.assetClass ?? 'stock').toLowerCase();
    if (!['stock', 'equity', 'us_equity'].includes(ac)) {
      throw new Error(`live: unexpected asset_class "${ac}" for ${p.symbol}; halting for manual review`);
    }
    positions[p.symbol] = Number(p.qty ?? p.quantity ?? 0);
  }

  const prices = {};
  // predicted.gg serves no quotes: caller supplies REFERENCE_PRICES JSON
  // (fresh external prices fetched by the runner) — required for live.
  if (process.env.REFERENCE_PRICES) {
    const ref = JSON.parse(process.env.REFERENCE_PRICES);
    for (const u of UNIVERSE) if (Number(ref[u.symbol]) > 0) prices[u.symbol] = Number(ref[u.symbol]);
  }
  if (Object.keys(prices).length < UNIVERSE.length && process.env.PREDICTED_QUOTE_PATH) {
    for (const u of UNIVERSE) {
      if (prices[u.symbol]) continue;
      const q = await apiFetch(quotePathTpl.replace('{symbol}', u.symbol));
      const px = pickNumber(q, ['price', 'last', 'close', 'ask']);
      if (px) prices[u.symbol] = px;
    }
  }
  if (Object.keys(prices).length < UNIVERSE.length) {
    throw new Error('live: REFERENCE_PRICES must cover every universe symbol');
  }

  const startEquity = state.startEquity ?? equity;
  state.startEquity = startEquity;
  const plan = planSession({
    equity, prices, positions,
    spyDayChangePct: Number(process.env.SPY_DAY_CHANGE_PCT || 0),
    dayPnlPct: Number(process.env.DAY_PNL_PCT || 0),
    cumPnlPct: ((equity / startEquity) - 1) * 100,
    sessionIndex: Number(process.env.SESSION_INDEX || 0),
    sessionsRemaining: Number(process.env.SESSIONS_REMAINING || 1),
    fillsSoFar: state.orders.filter((o) => o.status === 'filled').length,
    fractional: process.env.FRACTIONAL_SHARES === '1',
  });
  console.log(JSON.stringify({ mode: 'live-plan', equity, ...plan }, null, 2));
  if (plan.aborted) throw new Error('live: plan aborted by risk cap');

  for (const order of plan.orders) {
    const tag = makeTag(commit8, state.nextTagN);
    state.nextTagN += 1; // burn the number before sending; never reuse
    const record = { tag, ...order, status: 'pending', at: new Date().toISOString() };
    state.orders.push(record);
    saveState(statePath, state);
    try {
      const resp = await apiFetch(orderPath, { method: 'POST', body: buildOrderPayload(order, tag) });
      record.status = 'submitted';
      record.responseId = resp?.order?.id ?? resp?.id ?? resp?.order_id ?? null;
      record.status = resp?.order?.status ?? record.status;
    } catch (err) {
      // Unknown outcome: the order may exist server-side. Halt, don't retry
      // blindly and double-buy. A human reconciles against the agent page.
      record.status = 'unknown';
      state.halted = true;
      saveState(statePath, state);
      throw new Error(`order ${tag} outcome unknown (${err.message}); halted for reconcile`);
    }
    saveState(statePath, state);
    console.log(`submitted ${tag} ${order.side} ${order.qty} ${order.symbol} @ limit ${order.limitPrice}`);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: node bot.mjs [--dry-run] | --simulate [sessions] | --live');
  } else if (args.includes('--simulate')) {
    const n = Number(args[args.indexOf('--simulate') + 1] || 3);
    console.log(JSON.stringify(simulate({ sessions: n }), null, 2));
  } else {
    runOnce({ live: args.includes('--live') }).catch((err) => {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    });
  }
}
