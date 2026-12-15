'use strict';
// Blakfire: a market for inbound channels on the Bitcoin Lightning network. A seller publishes an
// ad (sizes, price per million sats, commitment, deadline); a buyer orders a channel of some size
// and pays a HOLD invoice of our node; when the chain shows the seller's channel to the buyer, the
// invoice is settled and the same amount, minus the routing fee, is paid to the seller. If the
// channel does not come in time the invoice is cancelled and the buyer gets the payment back.
// We take no commission.
//
// This file is the stored state machine, with no I/O (the caller passes the clock and does the
// Lightning and chain calls), so every transition can be unit-tested.
//
// Orders:
//   awaiting_payment ──(HTLC held)──> paid ──(channel seen)──> channel_seen ──(invoice settled)──> settled
//      │                               │                                                          │
//      ├─(not paid in time)─> unpaid   ├─(deadline + grace passed)─> expired  (refund, −25)        ├─ dest known ─> paying ─> paid_out
//      └─(buyer cancels)───> cancelled ├─(seller declines)─────────> declined (refund, −5)          └─ no dest ───> awaiting_invoice ─> paying
//                                      └─(HTLC too close to expiry)> cancelled (refund, no fault)          paying ─(too many failures)─> payout_failed
//
// `decision` is set once ('settle' or 'cancel') and never changes: the invoice is only ever settled
// or cancelled, never both, whatever happens between restarts.
//
// The channel the seller owes is stored as an L2L-style assignment {from: seller, to: buyer,
// status, channel}, so Lightning2Lightning's track/judgePenalty/expirePenalties and its
// reputation work on orders unchanged: declining is −5, not opening in time is −25, a forced close before the
// commitment is −20 if the buyer confirms it, and so on.

const DAY = 86400 * 1000;
const HOUR = 3600 * 1000;

const LIMITS = {
  minSize: 20_000,                 // sats
  maxSize: 5_000_000_000,          // 50 BTC
  maxPricePpm: 500_000,            // sats per million sats of channel (50 %)
  minCommitDays: 7,
  maxCommitDays: 365,
  minDeadlineHours: 1,
  // A paid order holds an HTLC on our node until the channel shows up or the deadline passes.
  // deadline + GRACE_MS must stay well inside the invoice's CLTV (see INVOICE_CLTV): 20 h + 2 h
  // is 22 h; 320 blocks minus the 30-block safety margin last ~46 h at the usual ~9.5 minutes per
  // block, and still 24 h at 5-minute blocks.
  maxDeadlineHours: 20,
  note: 280,
};
const DEFAULTS = { commit_days: 30, deadline_hours: 12 };
const PAY_WINDOW_MS = 10 * 60 * 1000;   // time to pay the hold invoice (also its expiry); configurable per call
const GRACE_MS = 2 * HOUR;              // after the deadline we keep looking (6 confirmations + announcement + indexer)
const LATE_WINDOW_MS = 7 * DAY;         // a channel that shows up this long after an expiry still forgives the penalty
const INVOICE_CLTV = 320;               // final CLTV delta of the hold invoice, in blocks
const CLTV_SAFETY_BLOCKS = 30;          // cancel (no fault) if the held HTLC gets this close to its expiry
const MAX_PAYOUT_FAILURES = 6;
const MAX_EVENTS = 100;

class MarketError extends Error {
  constructor(code, message, extra) { super(message); this.code = code; this.extra = extra; }
}

// ---------- money ----------
// Price of a channel of `size` sats at `ppm` sats per million: rounded up, at least 1 sat.
function priceFor(size, ppm) {
  const p = (BigInt(size) * BigInt(ppm) + 999_999n) / 1_000_000n;
  return Math.max(1, Number(p));
}
// Most we let the payout spend on routing: max(10 sats, 1 %), never more than the price itself.
function feeCap(price) {
  return Math.min(price, Math.max(10, Math.ceil(price / 100)));
}
// Payout amounts the seller may ask for with a BOLT11 invoice: price − feeCap .. price. Whatever
// is left between the invoice and the price is the routing fee budget.
function invoiceRange(order) {
  return { min: order.price - order.fee_cap, max: order.price };
}

// ---------- input checks ----------
const FORBIDDEN = new RegExp('[\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u2069\\uFEFF]');
function cleanNote(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new MarketError('bad_ad', 'note: must be text', { field: 'note' });
  let s = v.normalize('NFC').replace(/\r\n?/g, '\n');
  if (FORBIDDEN.test(s)) throw new MarketError('bad_ad', 'note: contains control or invisible characters', { field: 'note' });
  if (/[<>]/.test(s)) throw new MarketError('bad_ad', 'note: plain text only, < and > are not allowed', { field: 'note' });
  s = s.split('\n').map((l) => l.replace(/[ \t]+$/g, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if ([...s].length > LIMITS.note) throw new MarketError('bad_ad', `note: too long (max ${LIMITS.note} characters)`, { field: 'note' });
  if (s.split('\n').length > 4) throw new MarketError('bad_ad', 'note: too many lines (max 4)', { field: 'note' });
  return s || undefined;
}

function int(field, v, min, max, dflt, code = 'bad_ad') {
  if (v === undefined || v === null || v === '') {
    if (dflt === undefined) throw new MarketError(code, `${field}: missing`, { field });
    return dflt;
  }
  const n = typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v.trim()) : v;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new MarketError(code, `${field}: must be a whole number from ${min} to ${max}`, { field });
  return n;
}

// Lightning Address (LUD-16): name@domain, a public DNS name only (no IPs, no ports, no "localhost").
const LNADDR_RE = /^[a-z0-9._+-]{1,64}@(?=.{4,190}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
function cleanLnAddress(v, field = 'payout_address') {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new MarketError('bad_ad', `${field}: must be text`, { field });
  const s = v.trim().toLowerCase();
  if (!LNADDR_RE.test(s)) throw new MarketError('bad_ad', `${field}: not a Lightning Address (name@domain)`, { field });
  return s;
}

// Payout destination of an ad: a Lightning Address, or a BOLT12 offer (lno1…, bech32 characters,
// no checksum). Whether the offer is for our chain and still valid is checked by the caller with
// the node (decode), since that needs the node.
const OFFER_RE = /^lno1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{20,1990}$/;
function cleanPayout(v, field = 'payout_address') {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new MarketError('bad_ad', `${field}: must be text`, { field });
  const s = v.trim().replace(/^lightning:/i, '');
  if (/^lno1/i.test(s)) {
    const o = s.toLowerCase();
    if (s !== o && s !== s.toUpperCase()) throw new MarketError('bad_ad', `${field}: mixed-case offer`, { field });
    if (!OFFER_RE.test(o)) throw new MarketError('bad_ad', `${field}: not a BOLT12 offer (lno1…)`, { field });
    return o;
  }
  if (/^ln[a-z]*1/i.test(s) && !s.includes('@')) throw new MarketError('bad_ad', `${field}: give a Lightning Address or a BOLT12 offer (lno1…), not an invoice`, { field });
  return cleanLnAddress(s, field);
}
const payoutDest = (v) => (!v ? null : v.startsWith('lno1') ? { type: 'bolt12', offer: v } : { type: 'lnaddress', address: v });

function validateAd(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new MarketError('bad_ad', 'ad: missing', { field: 'ad' });
  const allowed = ['min_size', 'max_size', 'price_ppm', 'commit_days', 'deadline_hours', 'payout_address', 'note'];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) throw new MarketError('bad_ad', `${k}: this field cannot be set`, { field: k });
  const min = int('min_size', input.min_size, LIMITS.minSize, LIMITS.maxSize);
  const max = int('max_size', input.max_size, LIMITS.minSize, LIMITS.maxSize, min);
  if (max < min) throw new MarketError('bad_ad', 'max_size: must be at least min_size', { field: 'max_size' });
  return {
    min_size: min,
    max_size: max,
    price_ppm: int('price_ppm', input.price_ppm, 0, LIMITS.maxPricePpm),
    commit_days: int('commit_days', input.commit_days, LIMITS.minCommitDays, LIMITS.maxCommitDays, DEFAULTS.commit_days),
    deadline_hours: int('deadline_hours', input.deadline_hours, LIMITS.minDeadlineHours, LIMITS.maxDeadlineHours, DEFAULTS.deadline_hours),
    payout_address: cleanPayout(input.payout_address),
    note: cleanNote(input.note),
  };
}

function event(x, now, kind, extra = {}) {
  x.events.push({ t: now, kind, ...extra });
  if (x.events.length > MAX_EVENTS) x.events.splice(0, x.events.length - MAX_EVENTS);
}

// ---------- ads ----------
function createAd({ id, seller, params, now }) {
  const p = validateAd(params);
  const ad = { id, v: 1, seller, ...p, state: 'active', paused_by: null, created_at: now, updated_at: now, events: [] };
  if (!p.payout_address) delete ad.payout_address;
  if (!p.note) delete ad.note;
  event(ad, now, 'created');
  return ad;
}

function updateAd(ad, params, now) {
  if (ad.state === 'deleted') throw new MarketError('gone', 'This ad was deleted.');
  const p = validateAd(params);
  for (const k of ['payout_address', 'note']) delete ad[k];
  Object.assign(ad, p);
  if (!p.payout_address) delete ad.payout_address;
  if (!p.note) delete ad.note;
  ad.updated_at = now;
  event(ad, now, 'updated');
  return ad;
}

// by: 'seller' or 'auto' (the node looks offline). A seller's pause is never lifted automatically.
function pauseAd(ad, by, now, reason) {
  if (ad.state === 'deleted') throw new MarketError('gone', 'This ad was deleted.');
  if (ad.state === 'paused' && (ad.paused_by === 'seller' || by === 'auto')) return false;
  ad.state = 'paused'; ad.paused_by = by; ad.updated_at = now;
  event(ad, now, 'paused', { by, ...(reason ? { reason } : {}) });
  return true;
}

function resumeAd(ad, by, now) {
  if (ad.state === 'deleted') throw new MarketError('gone', 'This ad was deleted.');
  if (ad.state !== 'paused') return false;
  if (by === 'auto' && ad.paused_by !== 'auto') return false;
  ad.state = 'active'; ad.paused_by = null; ad.updated_at = now;
  event(ad, now, 'resumed', { by });
  return true;
}

function deleteAd(ad, now) {
  if (ad.state === 'deleted') return false;
  ad.state = 'deleted'; ad.updated_at = now;
  event(ad, now, 'deleted');
  return true;
}

// ---------- orders ----------
const ACTIVE = ['awaiting_payment', 'paid', 'channel_seen', 'settled', 'awaiting_invoice', 'paying'];
const isActive = (o) => ACTIVE.includes(o.state);

// Checks an order request against the ad; returns {size, price, fee_cap}.
function quote(ad, size) {
  const n = int('size', size, LIMITS.minSize, LIMITS.maxSize, undefined, 'bad_order');
  if (n < ad.min_size || n > ad.max_size) throw new MarketError('bad_order', `size: this ad sells channels from ${ad.min_size} to ${ad.max_size} sats`, { field: 'size' });
  const price = priceFor(n, ad.price_ppm);
  return { size: n, price, fee_cap: feeCap(price) };
}

// inv: {hash, preimage, bolt11, cltv} of the hold invoice already added to our node.
function createOrder({ id, ad, buyer, size, now, inv, payWindowMs = PAY_WINDOW_MS }) {
  if (ad.state !== 'active') throw new MarketError('not_active', 'This ad is not taking orders now.');
  if (buyer === ad.seller) throw new MarketError('own_ad', 'You cannot buy from your own ad.');
  const q = quote(ad, size);
  const o = {
    id, v: 1, kind: 'blakfire', ad: ad.id, seller: ad.seller, buyer,
    size: q.size, price_ppm: ad.price_ppm, price: q.price, fee_cap: q.fee_cap,
    min_lifetime_days: ad.commit_days, deadline_hours: ad.deadline_hours,
    created_at: now, pay_by: now + payWindowMs,
    state: 'awaiting_payment', decision: null, refunded: false,
    inv: { hash: inv.hash, preimage: inv.preimage, bolt11: inv.bolt11, cltv: inv.cltv, state: 'OPEN' },
    paid_at: null, paid_height: null, htlc_expiry: null, open_deadline: null,
    funding: null,
    payout: { dest: payoutDest(ad.payout_address), attempts: [], done: null },
    assignments: [{ from: ad.seller, to: buyer, status: 'pending' }],
    events: [],
  };
  event(o, now, 'created', { pk: buyer });
  return o;
}

function must(o, states, code = 'wrong_state') {
  if (!states.includes(o.state)) throw new MarketError(code, `Not possible now (order is ${o.state}).`);
}

// The buyer's HTLC is held by our node. height: chain tip now (channels funded before do not
// count); htlcExpiry: lowest expiry height of the held HTLCs.
function markPaid(o, { now, height, htlcExpiry }) {
  must(o, ['awaiting_payment']);
  o.state = 'paid';
  o.inv.state = 'ACCEPTED';
  o.paid_at = now;
  o.paid_height = Number.isSafeInteger(height) ? height : null;
  o.htlc_expiry = Number.isSafeInteger(htlcExpiry) ? htlcExpiry : null;
  o.open_deadline = now + o.deadline_hours * HOUR;
  event(o, now, 'paid');
}

// The invoice was not paid in its window (or LND dropped it before payment).
function markUnpaid(o, now) {
  must(o, ['awaiting_payment']);
  o.state = 'unpaid'; o.decision = 'cancel'; o.closed_at = now;
  o.assignments[0].status = 'void';
  event(o, now, 'unpaid');
}

function buyerCancel(o, pk, now) {
  if (pk !== o.buyer) throw new MarketError('not_buyer', 'Only the buyer can cancel this order.');
  must(o, ['awaiting_payment'], 'locked');
  o.state = 'cancelled'; o.decision = 'cancel'; o.closed_at = now;
  o.assignments[0].status = 'void';
  event(o, now, 'cancelled', { pk });
}

function decline(o, pk, now) {
  if (pk !== o.seller) throw new MarketError('not_seller', 'Only the seller can decline this order.');
  must(o, ['paid'], 'locked');
  // Declining (any time before the channel is seen) costs −5; letting it expire costs −25.
  o.state = 'declined'; o.decision = 'cancel'; o.closed_at = now;
  o.assignments[0].status = 'declined';
  event(o, now, 'declined', { pk });
  return { declined: true };
}

// The held HTLC is too close to its expiry (or LND cancelled the invoice on its own): give the
// payment back, nobody's fault.
function safetyCancel(o, now, reason) {
  must(o, ['awaiting_payment', 'paid']);
  o.state = 'cancelled'; o.decision = 'cancel'; o.closed_at = now;
  o.assignments[0].status = 'void';
  event(o, now, 'cancelled', { reason });
}

// The seller says which output funds the channel ("txid:vout"); checked against the chain by the
// caller. It only helps the buyer confirm early; the graph can also find the channel alone.
function declareFunding(o, pk, outpoint, now) {
  if (pk !== o.seller) throw new MarketError('not_seller', 'Only the seller can say which transaction funds the channel.');
  must(o, ['paid']);
  const m = /^([0-9a-f]{64}):(\d{1,5})$/.exec(String(outpoint || '').trim().toLowerCase());
  if (!m) throw new MarketError('bad_outpoint', 'Give the funding output as txid:index.', { field: 'outpoint' });
  o.funding = { txid: m[1], vout: Number(m[2]), at: now };
  event(o, now, 'funding', { pk, txid: m[1], vout: Number(m[2]) });
  return o.funding;
}

// Deadline (+ grace) passed with no channel: cancel the invoice, the seller missed it (−25).
function checkDeadline(o, now) {
  if (o.state !== 'paid' || now <= o.open_deadline + GRACE_MS) return false;
  o.state = 'expired'; o.decision = 'cancel'; o.closed_at = now;
  o.assignments[0].status = 'missed';
  event(o, now, 'expired');
  return true;
}

// ch: {id?, short_id?, txid, vout?, capacity, block?, opened_at?, proof}. proof: 'graph' (the
// announced channel between the two, funder traced to the seller or not traceable),
// 'buyer' (the buyer confirmed it, and the funding output checked out on chain).
function channelSeen(o, ch, now) {
  must(o, ['paid']);
  if (!(ch.capacity >= o.size)) throw new MarketError('too_small', 'That channel is smaller than the order.');
  o.state = 'channel_seen'; o.decision = 'settle';
  const a = o.assignments[0];
  a.status = 'opened';
  a.channel = { ...ch };
  a.seen_at = now;
  event(o, now, 'opened', { channel: ch.id || `${ch.txid}:${ch.vout}`, proof: ch.proof });
}

// LND says the invoice is settled (we have the buyer's payment). Payout next.
// internal: the seller IS the escrow node, so settling already put the sats in the seller's node:
// nothing to pay out (no routing fee, no leftover).
function markSettled(o, now, { internal = false } = {}) {
  must(o, ['channel_seen']);
  o.inv.state = 'SETTLED';
  event(o, now, 'settled');
  if (internal) {
    o.payout.dest = { type: 'internal' };
    o.payout.done = { internal: true, amount: o.price, fee: 0, unused: 0, at: now };
    o.state = 'paid_out'; o.closed_at = now;
    event(o, now, 'paid_out', { amount: o.price, fee: 0, internal: true });
    return;
  }
  o.state = o.payout.dest ? 'paying' : 'awaiting_invoice';
}

// LND says the invoice is cancelled: the buyer has the payment back.
function markRefunded(o, now) {
  if (o.decision !== 'cancel' || o.refunded) return false;
  o.refunded = true; o.inv.state = 'CANCELED';
  event(o, now, 'refunded');
  return true;
}

// The seller gives a BOLT11 invoice for the payout. inv: the decoded invoice {amount, dest,
// hash, expires_at (ms)}. Its amount must be in invoiceRange: the rest pays the routing.
function setPayoutInvoice(o, pk, bolt11, inv, now) {
  if (pk !== o.seller) throw new MarketError('not_seller', 'Only the seller can give the payout invoice.');
  must(o, ['awaiting_invoice', 'paying', 'payout_failed']);
  if (o.payout.attempts.some((x) => x.status === 'in_flight')) throw new MarketError('busy', 'A payment is in flight; wait for it to finish.');
  const r = invoiceRange(o);
  if (!Number.isSafeInteger(inv.amount) || inv.amount < r.min || inv.amount > r.max) {
    throw new MarketError('bad_invoice', `The invoice must be for ${r.min} to ${r.max} sats.`, { min: r.min, max: r.max });
  }
  if (!(inv.expires_at > now + 10 * 60 * 1000)) throw new MarketError('bad_invoice', 'The invoice expires too soon (at least 10 minutes left).');
  if (o.payout.attempts.some((x) => x.hash === inv.hash)) throw new MarketError('bad_invoice', 'That invoice was already tried.');
  o.payout.dest = { type: 'bolt11', bolt11, amount: inv.amount, hash: inv.hash, dest: inv.dest, expires_at: inv.expires_at };
  o.payout.failures_since_dest = 0;
  o.state = 'paying';
  event(o, now, 'payout_invoice', { pk, amount: inv.amount });
}

// Before calling LND to pay: record the attempt, so a restart finds it and never pays twice.
// a: {hash, amount, fee_limit, bolt11, via}.
function startAttempt(o, a, now) {
  must(o, ['paying']);
  if (o.payout.done) throw new MarketError('already_paid', 'Already paid out.');
  if (o.payout.attempts.some((x) => x.status === 'in_flight')) throw new MarketError('busy', 'A payment is already in flight.');
  if (!Number.isSafeInteger(a.amount) || !Number.isSafeInteger(a.fee_limit) || a.amount < 1 || a.fee_limit < 0) throw new MarketError('bad_attempt', 'Bad payout amount.');
  if (a.amount + a.fee_limit > o.price) throw new MarketError('bad_attempt', 'Payout plus routing fee would exceed what the buyer paid.');
  if (a.fee_limit > o.fee_cap) throw new MarketError('bad_attempt', 'Routing fee limit above the cap.');
  if (o.payout.attempts.some((x) => x.hash === a.hash && x.status === 'succeeded')) throw new MarketError('already_paid', 'Already paid out.');
  const rec = { hash: a.hash, amount: a.amount, fee_limit: a.fee_limit, bolt11: a.bolt11, via: a.via, status: 'in_flight', at: now };
  o.payout.attempts.push(rec);
  return rec;
}

// result: {status: 'succeeded'|'failed', fee (sats), reason}
function finishAttempt(o, hash, result, now) {
  const a = o.payout.attempts.find((x) => x.hash === hash && x.status === 'in_flight');
  if (!a) return null;
  a.status = result.status; a.done_at = now;
  if (result.status === 'succeeded') {
    a.fee = Number(result.fee) || 0;
    o.payout.done = { hash, amount: a.amount, fee: a.fee, at: now, unused: o.price - a.amount - a.fee };
    o.state = 'paid_out'; o.closed_at = now;
    event(o, now, 'paid_out', { amount: a.amount, fee: a.fee });
    return { kind: 'paid_out' };
  }
  a.reason = String(result.reason || 'failed').slice(0, 120);
  o.payout.failures_since_dest = (o.payout.failures_since_dest || 0) + 1;
  event(o, now, 'payout_failed_try', { reason: a.reason });
  const fails = o.payout.attempts.filter((x) => x.status === 'failed').length;
  // A seller's invoice that failed twice, or expired, needs a new one; too many failures overall
  // stop the automatic retries (the seller can still give an invoice; we look at it by hand).
  if (fails >= MAX_PAYOUT_FAILURES) {
    o.state = 'payout_failed';
    event(o, now, 'payout_failed');
    return { kind: 'payout_failed' };
  }
  if (o.payout.dest?.type === 'bolt11' && (o.payout.failures_since_dest >= 2 || !(o.payout.dest.expires_at > now + 60 * 1000))) {
    o.payout.dest = null;
    o.state = 'awaiting_invoice';
    event(o, now, 'need_invoice');
    return { kind: 'need_invoice' };
  }
  return { kind: 'retry' };
}

// The seller's channel showed up after the order was cancelled for lack of it (expired, or a late
// decline): no payout (the buyer was refunded and keeps a free channel), but the missed-channel
// penalty is forgiven. ch as in channelSeen.
function lateChannel(o, ch, now) {
  const a = o.assignments[0];
  if (o.state !== 'expired' || a.status !== 'missed') throw new MarketError('wrong_state', 'No missed channel to forgive.');
  if (!(ch.capacity >= o.size)) throw new MarketError('too_small', 'That channel is smaller than the order.');
  if (now > (o.closed_at || 0) + LATE_WINDOW_MS) throw new MarketError('wrong_state', 'Too late.');
  a.status = 'late';
  a.channel = { ...ch, late: true };
  a.seen_at = now;
  event(o, now, 'late_channel', { channel: ch.id || `${ch.txid}:${ch.vout}` });
}

// What the order looks like to Lightning2Lightning's reputation (a 2-node "ring": the seller
// opens to the buyer). Orders never paid, or cancelled without fault, count for nothing.
function asRing(o) {
  const a = o.assignments[0];
  let state;
  if (o.state === 'paid') state = 'opening';
  else if (['channel_seen', 'settled', 'awaiting_invoice', 'paying', 'paid_out', 'payout_failed'].includes(o.state)) state = 'complete';
  else if (['missed', 'late', 'declined'].includes(a.status)) state = 'failed'; // 'late' counts for nothing, 'declined' −5
  else state = 'cancelled';
  return {
    id: o.id, kind: 'blakfire', state, size: 2, capacity: o.size, min_lifetime_days: o.min_lifetime_days,
    created_at: o.created_at, filled_at: o.paid_at,
    members: [{ pk: o.seller }, { pk: o.buyer }],
    assignments: [a],
  };
}

module.exports = {
  LIMITS, DEFAULTS, PAY_WINDOW_MS, GRACE_MS, LATE_WINDOW_MS, INVOICE_CLTV, CLTV_SAFETY_BLOCKS, MAX_PAYOUT_FAILURES, HOUR, DAY,
  MarketError, priceFor, feeCap, invoiceRange, validateAd, cleanLnAddress, cleanPayout, payoutDest, quote, isActive, ACTIVE,
  createAd, updateAd, pauseAd, resumeAd, deleteAd,
  createOrder, markPaid, markUnpaid, buyerCancel, decline, safetyCancel, declareFunding, checkDeadline,
  channelSeen, lateChannel, markSettled, markRefunded, setPayoutInvoice, startAttempt, finishAttempt, asRing,
};
