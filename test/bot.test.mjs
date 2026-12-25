import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIG, UNIVERSE, makeTag, validateCommit8, TAG_RE, mppm,
  nyseSessionState, planSession, simulate, buildOrderPayload, sizeOrder,
} from '../bot.mjs';

const PRICES = { SPY: 600, DIA: 440, SCHD: 28, XLP: 80, XLV: 150, XLU: 75, MSFT: 500, JPM: 280, PG: 160 };
const baseSnap = {
  equity: 100000, prices: PRICES, positions: {},
  spyDayChangePct: 0, dayPnlPct: 0, cumPnlPct: 0,
  sessionIndex: 2, sessionsRemaining: 3, fillsSoFar: 0, fractional: false,
};

test('universe weights sum to gross target, whitelist only', () => {
  assert.equal(UNIVERSE.reduce((a, u) => a + u.weightPct, 0), CONFIG.grossTargetPct);
  for (const u of UNIVERSE) assert.ok(u.weightPct <= CONFIG.perNameCapPct);
});

test('tag format mf1.<commit8>.<n>', () => {
  assert.equal(makeTag('a1b2c3d4', 7), 'mf1.a1b2c3d4.7');
  assert.match(makeTag('0123abcd', 123), TAG_RE);
  assert.ok(validateCommit8('deadbeef'));
  assert.ok(!validateCommit8('DEADBEEF')); // must be lowercase hex
  assert.ok(!validateCommit8('abc'));
  assert.throws(() => makeTag('nope', 1));
  assert.throws(() => makeTag('deadbeef', 0));
});

test('MPPM gamma=10 punishes variance (anti-lottery core)', () => {
  // Steady small gains: positive.
  assert.ok(mppm([0.001, 0.001, 0.001, 0.001, 0.001]) > 0);
  // Same-ish mean, lottery path +2%/-2%: negative despite ~flat total.
  assert.ok(mppm([0.02, -0.02, 0.02, -0.02, 0]) < 0);
  // One big down day wipes out several good days.
  assert.ok(mppm([0.004, 0.004, 0.004, 0.004, -0.02]) < 0);
  // Cash (all zero) is exactly 0 -> not >0, so some exposure is required.
  assert.equal(mppm([0, 0, 0]), 0);
});

test('plan respects gross hard cap and per-order cap', () => {
  const plan = planSession(baseSnap);
  assert.ok(!plan.aborted);
  assert.ok(plan.grossPct <= CONFIG.grossHardCapPct);
  assert.ok(plan.orders.length <= CONFIG.maxOrdersPerSession);
  for (const o of plan.orders) {
    assert.equal(o.side, 'buy');
    assert.ok(o.estDollars <= (CONFIG.singleOrderCapPct / 100) * baseSnap.equity + 600);
    assert.ok(UNIVERSE.some((u) => u.symbol === o.symbol));
  }
});

test('session 1 ramp deploys roughly half target', () => {
  const plan = planSession({ ...baseSnap, sessionIndex: 0 });
  assert.ok(plan.grossPct > 8 && plan.grossPct < 20, `gross ${plan.grossPct}%`);
});

test('SPY crash defers buys; hard stop sells to flat, never shorts', () => {
  const crash = planSession({ ...baseSnap, spyDayChangePct: -2.5 });
  assert.equal(crash.orders.filter((o) => o.side === 'buy').length, 0);

  const held = { SPY: 13, DIA: 9, SCHD: 140, XLP: 37, XLV: 20, XLU: 26, MSFT: 4, JPM: 7, PG: 12 };
  const stop = planSession({ ...baseSnap, positions: held, cumPnlPct: -1.6 });
  assert.ok(stop.orders.length > 0);
  for (const o of stop.orders) {
    assert.equal(o.side, 'sell');
    assert.ok(o.qty <= held[o.symbol], 'never sell more than held');
  }
});

test('lock-in halves exposure after a good run', () => {
  const held = { SPY: 13, DIA: 9, SCHD: 140, XLP: 37, XLV: 20, XLU: 26, MSFT: 4, JPM: 7, PG: 12 };
  const plan = planSession({ ...baseSnap, positions: held, cumPnlPct: 1.8 });
  assert.equal(plan.scale, 0.5);
  assert.ok(plan.orders.every((o) => o.side === 'sell'));
});

test('whole-share sizing: small account still gets sensible orders', () => {
  // $10k equity, 2% target = $200 vs SPY $600: one share would be 6% of
  // equity and >1.5x intended dollars -> skip (qty 0), don't overshoot.
  assert.equal(sizeOrder({ dollars: 200, price: 600, equity: 10000 }), 0);
  // SCHD at $28 fits fine.
  assert.equal(sizeOrder({ dollars: 200, price: 28, equity: 10000 }), 7);
  // Single-order cap 8% binds.
  assert.ok(sizeOrder({ dollars: 50000, price: 100, equity: 100000 }) <= 80);
});

test('NYSE window guard (ET, holidays, weekends)', () => {
  // Mon 2026-12-28 10:00 ET = 15:00 UTC -> in window
  assert.ok(nyseSessionState(new Date('2026-12-28T15:00:00Z')).inWindow);
  // Mon 2026-12-28 09:00 ET = 14:00 UTC -> before window
  assert.ok(!nyseSessionState(new Date('2026-12-28T14:00:00Z')).inWindow);
  // Fri 2026-12-25 Christmas -> holiday
  const xmas = nyseSessionState(new Date('2026-12-25T15:00:00Z'));
  assert.ok(xmas.isHoliday && !xmas.inWindow);
  // Sat 2026-12-26 -> weekend
  assert.ok(!nyseSessionState(new Date('2026-12-26T15:00:00Z')).inWindow);
});

test('order payload carries the tag', () => {
  const p = buildOrderPayload(
    { symbol: 'SPY', side: 'buy', qty: 3, limitPrice: 600.6 }, 'mf1.deadbeef.1');
  assert.equal(p.asset_class, 'stock');
  assert.equal(p.qty, '3');
  assert.equal(p.client_order_id, 'mf1.deadbeef.1');
  assert.equal(p.type, 'limit');
});

test('3-session simulation reaches >=10 fills, 100% tagged, capped gross', () => {
  const sim = simulate({ sessions: 3, equity: 100000 });
  assert.ok(sim.fills >= 10, `fills=${sim.fills}`);
  assert.equal(sim.taggedPct, 100);
  assert.ok(sim.grossPct <= CONFIG.grossHardCapPct, `gross=${sim.grossPct}%`);
  for (const o of sim.log) assert.match(o.tag, TAG_RE);
  // Tag counters are unique and sequential.
  const ns = sim.log.map((o) => Number(o.tag.split('.')[2]));
  assert.deepEqual(ns, ns.map((_, i) => i + 1));
});

test('5-session simulation also satisfies fills quota', () => {
  const sim = simulate({ sessions: 5, equity: 100000 });
  assert.ok(sim.fills >= 12, `fills=${sim.fills}`);
});
