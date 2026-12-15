'use strict';
// Lightning adapter of Blakfire. Two implementations with the same interface:
//
//   addHoldInvoice({hash, valueSat, memo, expirySec, cltv}) -> {bolt11}
//   lookupInvoice(hash)            -> {state: OPEN|ACCEPTED|SETTLED|CANCELED, htlcExpiry, amtPaidSat} | null (unknown)
//   settleInvoice(preimage)        -> true        (already settled counts as done)
//   cancelInvoice(hash)            -> true        (already cancelled counts as done; settled throws)
//   decodePayReq(bolt11)           -> {dest, hash, amount, expires_at (ms), created_at (ms)}
//   estimateFee(dest, amountSat)   -> sats (routing fee estimate) | null
//   payInvoice({bolt11, feeLimitSat, timeoutSec}) -> {status: SUCCEEDED|FAILED|IN_FLIGHT, feeSat, reason}
//   trackPayment(hash)             -> {status: SUCCEEDED|FAILED|IN_FLIGHT, feeSat, reason} | null (never sent)
//   BOLT12 (offersrpc of Lightning Fork):
//   decodeBolt12(str)              -> {type, forThisChain, valid, error, ours, amountMsat, absoluteExpiry (s)}
//   fetchInvoice({offer, amountMsat, payerNote, timeoutSec}) -> {bolt12 (lni1…), hash, amountMsat, expiresAt (ms)}
//   payOffer({invoice, feeLimitMsat, timeoutSec}) -> {status: 'SUCCEEDED', hash, feeSat}; throws when the
//                                    payment did not succeed (the caller then tracks the hash: it may
//                                    still be in flight, and only FAILED allows another attempt)
//
// RealLnd talks to LND's REST API with a macaroon limited to exactly these calls (see the
// README: `lncli bakemacaroon uri:...`). FakeLnd keeps invoices and payments in a JSON
// file; it is what staging and the tests use, together with the simulated chain (sim.js).
// Hashes and preimages are hex everywhere in Blakfire; the REST API wants base64.

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');
// Hashes in URLs (query or path) are base64url WITH its padding, the "=" escaped: LND's gateway
// refuses the unpadded form ("illegal base64 data at input byte 40" for a 32-byte hash).
const b64url = (hex) => {
  const s = Buffer.from(hex, 'hex').toString('base64url');
  return s + '%3D'.repeat((4 - (s.length % 4)) % 4);
};
const hexOf = (b) => (b ? Buffer.from(b, 'base64').toString('hex') : '');
const sha256hex = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

class LndError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// ---------------------------------------------------------------------------------------------
class RealLnd {
  // rest: https://host:port (plain http only on loopback, for tests); macaroonHex; ca: PEM buffer.
  constructor({ rest, macaroonHex, ca, timeoutMs = 15000 }) {
    const u = new URL(rest);
    if (u.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) throw new Error('LND REST over plain http only on loopback');
    if (!/^[0-9a-f]{40,2000}$/.test(macaroonHex || '')) throw new Error('LND macaroon missing');
    Object.assign(this, { rest, macaroonHex, ca, timeoutMs, mode: 'real' });
  }

  // One request; stream=true collects newline-delimited JSON objects until `until(obj)` says stop.
  call(method, path, body, { stream = false, until, timeoutMs } = {}) {
    const u = new URL(path, this.rest);
    const mod = u.protocol === 'https:' ? https : http;
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = mod.request(u, {
        method, ca: this.ca, timeout: timeoutMs || this.timeoutMs,
        headers: { 'Grpc-Metadata-macaroon': this.macaroonHex, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
      }, (res) => {
        let buf = ''; const objs = []; let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); req.destroy(); } };
        res.on('data', (c) => {
          buf += c;
          if (buf.length > 1 << 20) { req.destroy(new LndError('LND: response too large')); return; }
          if (!stream) return;
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line) continue;
            let j; try { j = JSON.parse(line); } catch (e) { continue; }
            if (j.error) { done = true; reject(new LndError(`LND: ${j.error.message || 'error'}`, res.statusCode)); req.destroy(); return; }
            objs.push(j.result || j);
            if (until && until(j.result || j)) { finish({ status: res.statusCode, objs }); return; }
          }
        });
        res.on('end', () => {
          if (done) return;
          if (stream) {
            if (buf.trim()) { try { const j = JSON.parse(buf); if (j.error) return reject(new LndError(`LND: ${j.error.message || 'error'}`, res.statusCode)); objs.push(j.result || j); } catch (e) { /* partial */ } }
            return finish({ status: res.statusCode, objs });
          }
          let j = {};
          try { j = buf ? JSON.parse(buf) : {}; } catch (e) { return reject(new LndError('LND: bad response', res.statusCode)); }
          if (res.statusCode !== 200) return reject(new LndError(`LND ${res.statusCode}: ${String(j.message || '').slice(0, 200)}`, res.statusCode));
          finish({ status: 200, body: j });
        });
      });
      req.on('timeout', () => req.destroy(new LndError('LND timeout')));
      req.on('error', (e) => reject(e instanceof LndError ? e : new LndError(`LND: ${e.message}`)));
      req.end(data);
    });
  }

  async addHoldInvoice({ hash, valueSat, memo, expirySec, cltv }) {
    const r = await this.call('POST', '/v2/invoices/hodl', { hash: b64(hash), value: String(valueSat), memo: String(memo || '').slice(0, 200), expiry: String(expirySec), cltv_expiry: String(cltv) });
    if (!r.body.payment_request) throw new LndError('LND: no payment_request');
    return { bolt11: r.body.payment_request };
  }

  async lookupInvoice(hash) {
    let r;
    try { r = await this.call('GET', `/v2/invoices/lookup?payment_hash=${b64url(hash)}`); } catch (e) {
      if (/unable to locate invoice|there are no existing invoices/i.test(e.message)) return null;
      throw e;
    }
    const b = r.body;
    const held = (b.htlcs || []).filter((h) => h.state === 'ACCEPTED' || h.state === 'SETTLED');
    const exp = held.map((h) => Number(h.expiry_height)).filter((n) => n > 0);
    return { state: b.state, htlcExpiry: exp.length ? Math.min(...exp) : null, amtPaidSat: Number(b.amt_paid_sat) || 0 };
  }

  async settleInvoice(preimage) {
    try { await this.call('POST', '/v2/invoices/settle', { preimage: b64(preimage) }); } catch (e) {
      if (/already settled/i.test(e.message)) return true;
      throw e;
    }
    return true;
  }

  async cancelInvoice(hash) {
    try { await this.call('POST', '/v2/invoices/cancel', { payment_hash: b64(hash) }); } catch (e) {
      if (/already canceled|already cancelled/i.test(e.message)) return true;
      throw e;
    }
    return true;
  }

  async decodePayReq(bolt11) {
    const r = await this.call('GET', `/v1/payreq/${encodeURIComponent(bolt11)}`);
    const b = r.body;
    const created = Number(b.timestamp) * 1000;
    return { dest: b.destination, hash: b.payment_hash, amount: Number(b.num_satoshis) || 0, msat: Number(b.num_msat) || 0, created_at: created, expires_at: created + (Number(b.expiry) || 3600) * 1000 };
  }

  async estimateFee(dest, amountSat) {
    try {
      const r = await this.call('POST', '/v2/router/route/estimatefee', { dest: b64(dest), amt_sat: String(amountSat) });
      const f = Number(r.body.routing_fee_msat);
      return Number.isFinite(f) ? Math.ceil(f / 1000) : null;
    } catch (e) { return null; }
  }

  static payResult(p) {
    const status = p.status === 'SUCCEEDED' ? 'SUCCEEDED' : p.status === 'FAILED' ? 'FAILED' : 'IN_FLIGHT';
    return { status, feeSat: Math.ceil((Number(p.fee_msat) || 0) / 1000), reason: p.failure_reason || null };
  }

  async payInvoice({ bolt11, feeLimitSat, timeoutSec = 60 }) {
    const final = (p) => p.status === 'SUCCEEDED' || p.status === 'FAILED';
    const r = await this.call('POST', '/v2/router/send', {
      payment_request: bolt11, fee_limit_sat: String(feeLimitSat), timeout_seconds: timeoutSec, no_inflight_updates: true,
      allow_self_payment: false, max_parts: 4,
    }, { stream: true, until: final, timeoutMs: (timeoutSec + 30) * 1000 });
    const last = r.objs[r.objs.length - 1];
    return last ? RealLnd.payResult(last) : { status: 'IN_FLIGHT', feeSat: 0, reason: null };
  }

  async decodeBolt12(str) {
    const r = await this.call('POST', '/v2/offers/decode', { bolt12: str });
    const b = r.body; const of = b.offer || {};
    return {
      type: b.type || '', forThisChain: b.for_this_chain === true, valid: b.valid === true, error: b.validation_error || null, ours: b.ours === true,
      amountMsat: Number(of.amount_msat) || 0, absoluteExpiry: Number(of.absolute_expiry) || 0,
    };
  }

  async fetchInvoice({ offer, amountMsat, payerNote, timeoutSec = 30 }) {
    const r = await this.call('POST', '/v2/offers/fetchinvoice', { offer, amount_msat: String(amountMsat), payer_note: String(payerNote || '').slice(0, 100), timeout_seconds: timeoutSec }, { timeoutMs: (timeoutSec + 15) * 1000 });
    const b = r.body; const inv = b.invoice || {};
    if (typeof b.bolt12 !== 'string' || !b.bolt12.startsWith('lni1')) throw new LndError('LND: no BOLT12 invoice');
    const created = (Number(inv.created_at) || 0) * 1000;
    return { bolt12: b.bolt12, hash: hexOf(inv.payment_hash), amountMsat: Number(inv.amount_msat) || 0, expiresAt: created + (Number(inv.relative_expiry) || 7200) * 1000 };
  }

  async payOffer({ invoice, feeLimitMsat, timeoutSec = 60 }) {
    // fee_limit_msat 0 would mean "the wallet's default limit", never "no fee": send at least 1.
    const r = await this.call('POST', '/v2/offers/pay', { invoice, fee_limit_msat: String(Math.max(1, feeLimitMsat)), timeout_seconds: timeoutSec, max_parts: 4 }, { timeoutMs: (timeoutSec + 30) * 1000 });
    return { status: 'SUCCEEDED', hash: hexOf(r.body.payment_hash), feeSat: Math.ceil((Number(r.body.fee_msat) || 0) / 1000) };
  }

  async trackPayment(hash) {
    const final = (p) => p.status === 'SUCCEEDED' || p.status === 'FAILED';
    try {
      const r = await this.call('GET', `/v2/router/track/${b64url(hash)}?no_inflight_updates=true`, undefined, { stream: true, until: final, timeoutMs: 20000 });
      const last = r.objs[r.objs.length - 1];
      return last ? RealLnd.payResult(last) : { status: 'IN_FLIGHT', feeSat: 0, reason: null };
    } catch (e) {
      if (/payment isn't initiated|not found|unknown payment/i.test(e.message)) return null;
      if (/timeout/i.test(e.message)) return { status: 'IN_FLIGHT', feeSat: 0, reason: null };
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Fake node: invoices and payments in a JSON file (survives restarts like the real thing).
// Its BOLT11 strings are "lnfake1" + base64url(JSON), which only FakeLnd decodes. Paying an
// invoice whose destination starts with 02ff always fails (to test payout failures); the fee is
// 1 sat + 0.1 % of the amount, rounded up.
const FAKE_PREFIX = 'lnfake1';
// Fake BOLT12 strings: "lno1"/"lni1" + JSON spelled in bech32 characters (5 bits per character).
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function toB32(buf) {
  let bits = 0; let val = 0; let out = '';
  for (const byte of buf) { val = (val << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function fromB32(str) {
  let bits = 0; let val = 0; const out = [];
  for (const c of str) { const i = B32.indexOf(c); if (i < 0) throw new LndError('LND 400: invalid bech32'); val = ((val << 5) | i) & 0xffff; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
class FakeLnd {
  constructor({ file, now = () => Date.now(), tip = () => null }) {
    Object.assign(this, { file, now, tip, mode: 'fake' });
    this.s = { invoices: {}, payments: {} };
    try { Object.assign(this.s, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { /* new */ }
  }
  save() {
    if (!this.file) return;
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.s), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }
  static encode(o) { return FAKE_PREFIX + Buffer.from(JSON.stringify(o)).toString('base64url'); }
  static decode(s) {
    if (typeof s !== 'string' || !s.startsWith(FAKE_PREFIX) || s.length > 2000) throw new LndError('LND 400: invalid payment request');
    try { return JSON.parse(Buffer.from(s.slice(FAKE_PREFIX.length), 'base64url').toString('utf8')); } catch (e) { throw new LndError('LND 400: invalid payment request'); }
  }
  // An invoice of some other node (the seller's payout invoice, in staging).
  static makeInvoice({ dest, amount, expirySec = 3600, now = Date.now() }) {
    const preimage = crypto.randomBytes(32).toString('hex');
    return { bolt11: FakeLnd.encode({ dest, amt: amount, hash: sha256hex(preimage), ts: Math.floor(now / 1000), exp: expirySec }), preimage };
  }
  static fee(amount) { return 1 + Math.ceil(amount / 1000); }
  // An offer of some other node (staging: the seller's payout offer). chain 'other' = another chain.
  static makeOffer({ dest, amountMsat = 0, chain = 'this', expiresAt = 0 }) {
    return 'lno1' + toB32(Buffer.from(JSON.stringify({ dest, amt: amountMsat, chain, exp: expiresAt })));
  }
  static decode12(str, hrp) {
    if (typeof str !== 'string' || !str.startsWith(hrp + '1') || str.length > 2100) throw new LndError(`LND 400: not a ${hrp === 'lno' ? 'offer' : 'invoice'}`);
    try { return JSON.parse(fromB32(str.slice(4)).toString('utf8')); } catch (e) { throw new LndError('LND 400: invalid bolt12'); }
  }

  async addHoldInvoice({ hash, valueSat, memo, expirySec, cltv }) {
    if (this.s.invoices[hash]) throw new LndError('LND 400: invoice with payment hash already exists');
    const bolt11 = FakeLnd.encode({ dest: '03' + 'fa'.repeat(32), amt: valueSat, hash, ts: Math.floor(this.now() / 1000), exp: expirySec, memo: String(memo || '').slice(0, 80) });
    this.s.invoices[hash] = { value: valueSat, state: 'OPEN', created: this.now(), expiry: expirySec, cltv, htlcExpiry: null };
    this.save();
    return { bolt11 };
  }
  inv(hash) {
    const i = this.s.invoices[hash];
    if (i && i.state === 'OPEN' && this.now() > i.created + i.expiry * 1000) { i.state = 'CANCELED'; this.save(); }
    return i;
  }
  async lookupInvoice(hash) {
    const i = this.inv(hash);
    return i ? { state: i.state, htlcExpiry: i.htlcExpiry, amtPaidSat: i.state === 'ACCEPTED' || i.state === 'SETTLED' ? i.value : 0 } : null;
  }
  async settleInvoice(preimage) {
    const i = this.inv(sha256hex(preimage));
    if (!i) throw new LndError('LND 400: unable to locate invoice');
    if (i.state === 'SETTLED') return true;
    if (i.state !== 'ACCEPTED') throw new LndError(`LND 400: invoice still ${i.state.toLowerCase()}`);
    i.state = 'SETTLED'; this.save();
    return true;
  }
  async cancelInvoice(hash) {
    const i = this.inv(hash);
    if (!i) throw new LndError('LND 400: unable to locate invoice');
    if (i.state === 'SETTLED') throw new LndError('LND 400: invoice already settled');
    i.state = 'CANCELED'; this.save();
    return true;
  }
  // Simulation: someone pays our hold invoice; the HTLC is held until settle/cancel.
  simPay(hash, height) {
    const i = this.inv(hash);
    if (!i) throw new LndError('no such invoice');
    if (i.state !== 'OPEN') throw new LndError(`invoice is ${i.state}`);
    i.state = 'ACCEPTED'; i.htlcExpiry = (height || 0) + i.cltv; this.save();
  }
  async decodePayReq(bolt11) {
    const d = FakeLnd.decode(bolt11);
    return { dest: d.dest, hash: d.hash, amount: Number(d.amt) || 0, msat: (Number(d.amt) || 0) * 1000, created_at: d.ts * 1000, expires_at: (d.ts + d.exp) * 1000 };
  }
  async estimateFee(dest, amountSat) { return FakeLnd.fee(amountSat); }
  async payInvoice({ bolt11, feeLimitSat }) {
    const d = FakeLnd.decode(bolt11);
    const prev = this.s.payments[d.hash];
    if (prev?.status === 'SUCCEEDED') return { status: 'FAILED', feeSat: 0, reason: 'FAILURE_REASON_ALREADY_PAID' };
    if (this.now() > (d.ts + d.exp) * 1000) return { status: 'FAILED', feeSat: 0, reason: 'FAILURE_REASON_INCORRECT_PAYMENT_DETAILS' };
    const fee = FakeLnd.fee(d.amt);
    const ok = !String(d.dest).startsWith('02ff') && fee <= feeLimitSat;
    const p = ok ? { status: 'SUCCEEDED', feeSat: fee, reason: null } : { status: 'FAILED', feeSat: 0, reason: 'FAILURE_REASON_NO_ROUTE' };
    this.s.payments[d.hash] = { ...p, amount: d.amt, dest: d.dest, at: this.now() };
    this.save();
    return p;
  }
  async decodeBolt12(str) {
    const o = FakeLnd.decode12(str, 'lno');
    const expired = o.exp && o.exp * 1000 < this.now();
    return { type: 'offer', forThisChain: o.chain === 'this', valid: o.chain === 'this' && !expired, error: expired ? 'offer expired' : o.chain !== 'this' ? 'not for this chain' : null, ours: o.dest === '03' + 'fa'.repeat(32), amountMsat: o.amt || 0, absoluteExpiry: o.exp || 0 };
  }
  async fetchInvoice({ offer, amountMsat }) {
    const o = FakeLnd.decode12(offer, 'lno');
    if (o.chain !== 'this') throw new LndError('LND 400: offer is not for this chain');
    if (o.amt && amountMsat < o.amt) throw new LndError('LND 400: amount below the offer');
    if (String(o.dest).startsWith('02ee')) throw new LndError('LND 503: no invoice from the issuer (timeout)');
    const preimage = crypto.randomBytes(32).toString('hex'); const hash = sha256hex(preimage);
    const ts = Math.floor(this.now() / 1000);
    return { bolt12: 'lni1' + toB32(Buffer.from(JSON.stringify({ dest: o.dest, amt: amountMsat, hash, ts, exp: 7200 }))), hash, amountMsat, expiresAt: (ts + 7200) * 1000 };
  }
  async payOffer({ invoice, feeLimitMsat }) {
    const d = FakeLnd.decode12(invoice, 'lni');
    const prev = this.s.payments[d.hash];
    if (prev?.status === 'SUCCEEDED') return { status: 'SUCCEEDED', hash: d.hash, feeSat: prev.feeSat };
    const sat = Math.floor(d.amt / 1000);
    const fee = FakeLnd.fee(sat);
    const ok = !String(d.dest).startsWith('02ff') && fee * 1000 <= feeLimitMsat;
    this.s.payments[d.hash] = ok ? { status: 'SUCCEEDED', feeSat: fee, reason: null, amount: sat, dest: d.dest, at: this.now() } : { status: 'FAILED', feeSat: 0, reason: 'FAILURE_REASON_NO_ROUTE', amount: sat, dest: d.dest, at: this.now() };
    this.save();
    if (!ok) throw new LndError(`LND 409: payment failed: no route; payment hash ${d.hash}`);
    return { status: 'SUCCEEDED', hash: d.hash, feeSat: fee };
  }

  async trackPayment(hash) {
    const p = this.s.payments[hash];
    return p ? { status: p.status, feeSat: p.feeSat, reason: p.reason } : null;
  }
}

module.exports = { RealLnd, FakeLnd, LndError, sha256hex, hexOf };
