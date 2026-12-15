'use strict';
// Blakfire market state machine and price math. Run: node --test test/unit/
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../blakfire/market');
const R = require('../l2l/ring');
const REP = require('../l2l/reputation');

const H = 3600 * 1000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 15, 12);
const pk = (c) => '02' + c.repeat(64);
const S = pk('a'); const B = pk('b');
const INV = { hash: 'ab'.repeat(32), preimage: 'cd'.repeat(32), bolt11: 'lnfake1x', cltv: M.INVOICE_CLTV };

function ad(params = {}) {
  return M.createAd({ id: 'a1a1a1a1a1a1', seller: S, params: { min_size: 100_000, max_size: 10_000_000, price_ppm: 2500, ...params }, now: T0 });
}
function order(params = {}, size = 1_000_000) {
  return M.createOrder({ id: 'o1o1o1o1o1o1', ad: ad(params), buyer: B, size, now: T0, inv: INV });
}
function paid(params, size) {
  const o = order(params, size);
  M.markPaid(o, { now: T0 + 60_000, height: 1000, htlcExpiry: 1288 });
  return o;
}

test('priceFor: size/1e6 x ppm, rounded up, at least 1 sat', () => {
  assert.equal(M.priceFor(1_000_000, 2500), 2500);
  assert.equal(M.priceFor(2_000_000, 2500), 5000);
  assert.equal(M.priceFor(1_000_001, 2500), 2501);          // 2500.0025 -> up
  assert.equal(M.priceFor(100_000, 1), 1);                   // 0.1 -> 1
  assert.equal(M.priceFor(20_000, 0), 1);                    // free ad still costs 1 sat
  assert.equal(M.priceFor(333_333, 3), 1);                   // 0.999999 -> 1
  assert.equal(M.priceFor(5_000_000_000, 500_000), 2_500_000_000); // biggest allowed, exact
  assert.equal(M.priceFor(4_999_999_999, 499_999), 2_499_995_000); // 2499994999.5000…: no float error (BigInt)
});

test('feeCap: max(10, 1 %) and never above the price', () => {
  assert.equal(M.feeCap(2500), 25);
  assert.equal(M.feeCap(500), 10);
  assert.equal(M.feeCap(1001), 11);
  assert.equal(M.feeCap(5), 5);
  assert.equal(M.feeCap(1), 1);
  const o = order();
  assert.deepEqual(M.invoiceRange(o), { min: 2475, max: 2500 });
});

test('validateAd: limits, defaults, Lightning Address', () => {
  const a = ad({ payout_address: ' Sats@Example.COM ' });
  assert.equal(a.commit_days, 30); assert.equal(a.deadline_hours, 12); assert.equal(a.payout_address, 'sats@example.com');
  assert.equal(a.state, 'active');
  for (const bad of [{ min_size: 1 }, { max_size: 50_000 }, { price_ppm: 500_001 }, { price_ppm: -1 }, { commit_days: 6 }, { commit_days: 366 },
    { deadline_hours: 0 }, { deadline_hours: 21 }, { payout_address: 'nope' }, { payout_address: 'a@127.0.0.1' }, { payout_address: 'a@localhost' },
    { note: '<script>' }, { x: 1 }, { price_ppm: 1.5 }]) {
    assert.throws(() => ad(bad), M.MarketError, JSON.stringify(bad));
  }
  assert.throws(() => M.validateAd(null), M.MarketError);
});

test('ad pause/resume: the seller\'s pause is never lifted automatically', () => {
  const a = ad();
  assert.equal(M.pauseAd(a, 'auto', T0, 'offline'), true);
  assert.equal(M.resumeAd(a, 'auto', T0), true);
  assert.equal(M.pauseAd(a, 'seller', T0), true);
  assert.equal(M.pauseAd(a, 'auto', T0), false);
  assert.equal(M.resumeAd(a, 'auto', T0), false);
  assert.equal(a.state, 'paused');
  assert.equal(M.resumeAd(a, 'seller', T0), true);
  M.deleteAd(a, T0);
  assert.throws(() => M.pauseAd(a, 'seller', T0), M.MarketError);
});

test('createOrder: size within the ad, not own ad, not paused', () => {
  const o = order();
  assert.equal(o.state, 'awaiting_payment'); assert.equal(o.price, 2500); assert.equal(o.fee_cap, 25);
  assert.equal(o.pay_by, T0 + M.PAY_WINDOW_MS);
  assert.throws(() => order({}, 50_000), M.MarketError);
  assert.throws(() => order({}, 20_000_000), M.MarketError);
  assert.throws(() => M.createOrder({ id: 'x', ad: ad(), buyer: S, size: 1e6, now: T0, inv: INV }), /own ad/);
  const a = ad(); M.pauseAd(a, 'seller', T0);
  assert.throws(() => M.createOrder({ id: 'x', ad: a, buyer: B, size: 1e6, now: T0, inv: INV }), /not taking orders/);
});

test('happy path: paid -> channel seen (settle) -> settled -> paying -> paid out', () => {
  const o = paid({ payout_address: 'me@example.com' });
  assert.equal(o.state, 'paid'); assert.equal(o.open_deadline, T0 + 60_000 + 12 * H); assert.equal(o.paid_height, 1000);
  assert.throws(() => M.channelSeen(o, { capacity: 999_999, txid: 'f'.repeat(64), vout: 0, proof: 'graph' }, T0), /smaller/);
  M.channelSeen(o, { id: '123', short_id: '1001x1x0', txid: 'f'.repeat(64), vout: 0, capacity: 1_000_000, proof: 'graph' }, T0 + H);
  assert.equal(o.state, 'channel_seen'); assert.equal(o.decision, 'settle'); assert.equal(o.assignments[0].status, 'opened');
  assert.equal(M.checkDeadline(o, T0 + 30 * H), false, 'no expiry once the channel is seen');
  M.markSettled(o, T0 + H);
  assert.equal(o.state, 'paying');
  const at = M.startAttempt(o, { hash: '11'.repeat(32), amount: 2490, fee_limit: 10, bolt11: 'x', via: 'lnaddress' }, T0 + H);
  assert.equal(at.status, 'in_flight');
  assert.throws(() => M.startAttempt(o, { hash: '22'.repeat(32), amount: 2490, fee_limit: 10 }, T0 + H), /in flight/);
  const r = M.finishAttempt(o, '11'.repeat(32), { status: 'succeeded', fee: 3 }, T0 + 2 * H);
  assert.equal(r.kind, 'paid_out'); assert.equal(o.state, 'paid_out');
  assert.deepEqual({ ...o.payout.done, at: 0 }, { hash: '11'.repeat(32), amount: 2490, fee: 3, unused: 7, at: 0 });
  assert.throws(() => M.startAttempt(o, { hash: '33'.repeat(32), amount: 1, fee_limit: 0 }, T0), M.MarketError, 'never twice');
});

test('payout never above what the buyer paid', () => {
  const o = paid({ payout_address: 'me@example.com' });
  M.channelSeen(o, { txid: 'f'.repeat(64), vout: 0, capacity: 2_000_000, proof: 'buyer' }, T0);
  M.markSettled(o, T0);
  assert.throws(() => M.startAttempt(o, { hash: '11'.repeat(32), amount: 2500, fee_limit: 1 }, T0), /exceed/);
  assert.throws(() => M.startAttempt(o, { hash: '11'.repeat(32), amount: 2400, fee_limit: 100 }, T0), /cap/);
  assert.throws(() => M.startAttempt(o, { hash: '11'.repeat(32), amount: 0, fee_limit: 0 }, T0), /Bad payout/);
});

test('no payout address: awaiting_invoice, then a BOLT11 in range', () => {
  const o = paid();
  M.channelSeen(o, { txid: 'f'.repeat(64), vout: 0, capacity: 1_000_000, proof: 'buyer' }, T0);
  M.markSettled(o, T0);
  assert.equal(o.state, 'awaiting_invoice');
  const inv = (amount, exp = T0 + H) => ({ amount, dest: pk('c'), hash: '44'.repeat(32), expires_at: exp });
  assert.throws(() => M.setPayoutInvoice(o, B, 'b', inv(2500), T0), /Only the seller/);
  assert.throws(() => M.setPayoutInvoice(o, S, 'b', inv(2501), T0), /2475 to 2500/);
  assert.throws(() => M.setPayoutInvoice(o, S, 'b', inv(2474), T0), /2475 to 2500/);
  assert.throws(() => M.setPayoutInvoice(o, S, 'b', inv(2480, T0 + 60_000), T0), /expires too soon/);
  M.setPayoutInvoice(o, S, 'b', inv(2480), T0);
  assert.equal(o.state, 'paying');
  // Two failures with the same invoice: ask for a new one.
  M.startAttempt(o, { hash: '44'.repeat(32), amount: 2480, fee_limit: 20 }, T0);
  assert.equal(M.finishAttempt(o, '44'.repeat(32), { status: 'failed', reason: 'NO_ROUTE' }, T0).kind, 'retry');
  o.payout.attempts[0].hash = 'used'; // LND retries the same hash; simulate the second try
  M.startAttempt(o, { hash: '44'.repeat(32), amount: 2480, fee_limit: 20 }, T0);
  assert.equal(M.finishAttempt(o, '44'.repeat(32), { status: 'failed', reason: 'NO_ROUTE' }, T0).kind, 'need_invoice');
  assert.equal(o.state, 'awaiting_invoice');
});

test('too many payout failures stop the retries', () => {
  const o = paid({ payout_address: 'me@example.com' });
  M.channelSeen(o, { txid: 'f'.repeat(64), vout: 0, capacity: 1_000_000, proof: 'buyer' }, T0);
  M.markSettled(o, T0);
  let r;
  for (let i = 0; i < M.MAX_PAYOUT_FAILURES; i++) {
    const h = String(i).padStart(2, '0').repeat(32);
    M.startAttempt(o, { hash: h, amount: 2475, fee_limit: 25 }, T0);
    r = M.finishAttempt(o, h, { status: 'failed', reason: 'x' }, T0);
  }
  assert.equal(r.kind, 'payout_failed'); assert.equal(o.state, 'payout_failed');
});

test('deadline: expiry after deadline + grace, seller missed (-25 through L2L reputation)', () => {
  const o = paid();
  assert.equal(M.checkDeadline(o, o.open_deadline + M.GRACE_MS), false);
  assert.equal(M.checkDeadline(o, o.open_deadline + M.GRACE_MS + 1), true);
  assert.equal(o.state, 'expired'); assert.equal(o.decision, 'cancel'); assert.equal(o.assignments[0].status, 'missed');
  assert.equal(M.markRefunded(o, T0), true); assert.equal(M.markRefunded(o, T0), false);
  const f = REP.factsFor(S, [M.asRing(o)], T0 / 1000);
  assert.equal(f.missed, 1);
  assert.equal(REP.score(f, null).score, 25);
  assert.equal(REP.factsFor(B, [M.asRing(o)], T0 / 1000).missed, 0, 'the buyer loses nothing');
});

test('hold time fits in the invoice CLTV even at 5-minute blocks', () => {
  const holdMs = M.LIMITS.maxDeadlineHours * H + M.GRACE_MS;
  const blocks = (M.INVOICE_CLTV - M.CLTV_SAFETY_BLOCKS) * 5 * 60 * 1000;
  assert.ok(holdMs < blocks, `${holdMs} < ${blocks}`);
});

test('decline: any time before the channel, −5; cancel and unpaid are nobody\'s fault', () => {
  const a = paid();
  assert.throws(() => M.decline(a, B, T0), /Only the seller/);
  M.decline(a, S, a.paid_at + 19 * H);
  assert.equal(a.state, 'declined'); assert.equal(a.decision, 'cancel'); assert.equal(a.assignments[0].status, 'declined');
  assert.equal(M.asRing(a).state, 'failed');
  const f = REP.factsFor(S, [M.asRing(a)], T0 / 1000);
  assert.equal(f.declined, 1); assert.equal(f.missed, 0); assert.equal(REP.score(f, null).score, 45);
  assert.equal(REP.factsFor(B, [M.asRing(a)], T0 / 1000).declined, 0, 'the buyer loses nothing');
  const b = paid(); M.channelSeen(b, { txid: 'f'.repeat(64), vout: 0, capacity: 1e6, proof: 'buyer' }, T0);
  assert.throws(() => M.decline(b, S, T0), M.MarketError, 'not once the channel is seen');
  const c = order();
  assert.throws(() => M.buyerCancel(c, S, T0), /Only the buyer/);
  M.buyerCancel(c, B, T0); assert.equal(c.state, 'cancelled'); assert.equal(c.decision, 'cancel');
  assert.throws(() => M.buyerCancel(paid(), B, T0), /Not possible/);
  const d = order(); M.markUnpaid(d, T0); assert.equal(d.state, 'unpaid'); assert.equal(M.asRing(d).state, 'cancelled');
  const e = paid(); M.safetyCancel(e, T0, 'cltv_safety'); assert.equal(e.state, 'cancelled'); assert.equal(e.assignments[0].status, 'void');
});

test('decision never flips: a settled order cannot be cancelled and the other way round', () => {
  const o = paid();
  M.channelSeen(o, { txid: 'f'.repeat(64), vout: 0, capacity: 1_000_000, proof: 'buyer' }, T0);
  assert.throws(() => M.decline(o, S, T0), M.MarketError);
  assert.throws(() => M.safetyCancel(o, T0, 'x'), M.MarketError);
  assert.equal(M.checkDeadline(o, T0 + 99 * DAY), false);
  const x = paid(); M.checkDeadline(x, T0 + DAY);
  assert.throws(() => M.channelSeen(x, { capacity: 1e6, proof: 'graph' }, T0), M.MarketError);
  assert.equal(M.markRefunded(o, T0), false, 'refund only after a cancel decision');
});

test('declareFunding: seller only, txid:vout', () => {
  const o = paid();
  assert.throws(() => M.declareFunding(o, B, `${'a'.repeat(64)}:0`, T0), /Only the seller/);
  assert.throws(() => M.declareFunding(o, S, 'nope', T0), /txid:index/);
  assert.deepEqual(M.declareFunding(o, S, `${'A'.repeat(64)}:1`, T0), { txid: 'a'.repeat(64), vout: 1, at: T0 });
});

test('closes after opening follow L2L rules (forced early close: buyer decides)', () => {
  const o = paid({ commit_days: 30 });
  M.channelSeen(o, { id: '77', short_id: '1001x1x0', txid: 'f'.repeat(64), vout: 0, capacity: 1e6, proof: 'graph', opened_at: T0 / 1000 }, T0);
  const ev = R.track(o, 0, { alive: false, closed_at: T0 / 1000 + 5 * 86400, close_type: 'force' }, T0 + 5 * DAY);
  assert.equal(ev.kind, 'penalty_pending');
  assert.throws(() => R.judgePenalty(o, S, '77', true, { now: T0 + 6 * DAY }), R.RingError);
  R.judgePenalty(o, B, '77', true, { now: T0 + 6 * DAY });
  const f = REP.factsFor(S, [M.asRing(o)], T0 / 1000 + 6 * 86400);
  assert.equal(f.opened, 1); assert.equal(f.forced, 1);
  const coop = paid({ commit_days: 30 });
  M.channelSeen(coop, { id: '78', txid: 'e'.repeat(64), vout: 0, capacity: 1e6, proof: 'graph', opened_at: T0 / 1000 }, T0);
  assert.equal(R.track(coop, 0, { alive: false, closed_at: T0 / 1000 + 86400, close_type: 'mutual' }, T0 + DAY).kind, 'closed_early');
});

test('pay window is configurable (default 10 minutes)', () => {
  assert.equal(M.PAY_WINDOW_MS, 10 * 60 * 1000);
  const o = M.createOrder({ id: 'x', ad: ad(), buyer: B, size: 1e6, now: T0, inv: INV, payWindowMs: 5 * 60 * 1000 });
  assert.equal(o.pay_by, T0 + 5 * 60 * 1000);
});

test('late channel after an expiry: no payout, the -25 is forgiven', () => {
  const o = paid();
  M.checkDeadline(o, o.open_deadline + M.GRACE_MS + 1);
  assert.equal(REP.factsFor(S, [M.asRing(o)], T0 / 1000).missed, 1);
  assert.throws(() => M.lateChannel(o, { txid: 'f'.repeat(64), vout: 0, capacity: 999, proof: 'graph' }, o.closed_at + 1), /smaller/);
  assert.throws(() => M.lateChannel(o, { txid: 'f'.repeat(64), vout: 0, capacity: 1e6, proof: 'graph' }, o.closed_at + M.LATE_WINDOW_MS + 1), /Too late/);
  M.lateChannel(o, { id: '9', txid: 'f'.repeat(64), vout: 0, capacity: 1e6, proof: 'graph' }, o.closed_at + DAY);
  assert.equal(o.state, 'expired'); assert.equal(o.decision, 'cancel'); assert.equal(o.assignments[0].status, 'late');
  const f = REP.factsFor(S, [M.asRing(o)], T0 / 1000);
  assert.equal(f.missed, 0); assert.equal(f.opened, 0); assert.equal(REP.score(f, null).score, 50);
  assert.throws(() => M.lateChannel(o, { capacity: 1e6 }, o.closed_at + DAY), /No missed channel/);
  // A decline (−5) is the seller's choice: a later channel does not change it.
  const d = paid(); M.decline(d, S, d.paid_at + H);
  assert.throws(() => M.lateChannel(d, { capacity: 1e6 }, d.closed_at + H), /No missed channel/);
});

test('payout destination: Lightning Address or BOLT12 offer, never an invoice', () => {
  const offer = 'lno1' + 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'.repeat(3);
  assert.equal(M.cleanPayout(offer), offer);
  assert.equal(M.cleanPayout(offer.toUpperCase()), offer);
  assert.equal(M.cleanPayout('lightning:' + offer), offer);
  assert.equal(M.cleanPayout('Me@Example.com'), 'me@example.com');
  for (const bad of ['lno1bio', 'lno1Qpzry9x8gf2tvdw0s3jn54khce6mua7l', 'lnbc10u1pxyz', 'lni1' + 'q'.repeat(40), 'nope']) assert.throws(() => M.cleanPayout(bad), M.MarketError, bad);
  const o = M.createOrder({ id: 'x', ad: ad({ payout_address: offer }), buyer: B, size: 1e6, now: T0, inv: INV });
  assert.deepEqual(o.payout.dest, { type: 'bolt12', offer });
  assert.deepEqual(order({ payout_address: 'me@example.com' }).payout.dest, { type: 'lnaddress', address: 'me@example.com' });
});

test('the escrow node selling: settling is the payment, nothing to pay out', () => {
  const o = paid({ payout_address: 'me@example.com' });
  M.channelSeen(o, { txid: 'f'.repeat(64), vout: 0, capacity: 1e6, proof: 'graph' }, T0);
  M.markSettled(o, T0 + H, { internal: true });
  assert.equal(o.state, 'paid_out'); assert.deepEqual(o.payout.dest, { type: 'internal' });
  assert.deepEqual(o.payout.done, { internal: true, amount: 2500, fee: 0, unused: 0, at: T0 + H });
  assert.equal(o.payout.attempts.length, 0);
  assert.throws(() => M.startAttempt(o, { hash: '11'.repeat(32), amount: 1, fee_limit: 0 }, T0), M.MarketError);
});
