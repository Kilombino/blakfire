'use strict';
// Blakfire's Lightning adapters. RealLnd is checked against a tiny local server that answers like
// LND's REST API (never a real node); FakeLnd is the staging one. Run: node --test test/unit/
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { RealLnd, FakeLnd, sha256hex } = require('../blakfire/lnd');
const { privateIp, fakeResolver } = require('../blakfire/lnurl');

const MAC = 'ab'.repeat(40);

function fakeRest(handler) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, mac: req.headers['grpc-metadata-macaroon'], body: body ? JSON.parse(body) : null });
      const [status, out, stream] = handler(req, body ? JSON.parse(body) : null);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      if (stream) { for (const o of out) res.write(JSON.stringify(o) + '\n'); res.end(); } else res.end(JSON.stringify(out));
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, calls, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('RealLnd refuses plain http off loopback and a missing macaroon', () => {
  assert.throws(() => new RealLnd({ rest: 'http://192.0.2.10:8080', macaroonHex: MAC }), /loopback/);
  assert.throws(() => new RealLnd({ rest: 'https://127.0.0.1:8080', macaroonHex: '' }), /macaroon/);
});

test('RealLnd: hold invoice, lookup, settle, cancel use the right REST calls', async () => {
  const preimage = crypto.randomBytes(32).toString('hex');
  const hash = sha256hex(preimage);
  const { srv, calls, url } = await fakeRest((req, b) => {
    if (req.url === '/v2/invoices/hodl') return [200, { payment_request: 'lnbc25u1xyz', add_index: '7' }];
    // Like LND's gateway: the hash in the URL must be padded base64(url); unpadded is refused.
    if (req.url.startsWith('/v2/invoices/lookup') && !/payment_hash=[A-Za-z0-9_-]{43}%3D$/.test(req.url)) return [400, { code: 3, message: 'parsing field "payment_hash": illegal base64 data at input byte 40' }];
    if (req.url.startsWith('/v2/invoices/lookup')) return [200, { state: 'ACCEPTED', amt_paid_sat: '2500', htlcs: [{ state: 'ACCEPTED', expiry_height: '1320' }, { state: 'CANCELED', expiry_height: '1100' }] }];
    if (req.url === '/v2/invoices/settle') return b.preimage === Buffer.from(preimage, 'hex').toString('base64') ? [200, {}] : [500, { message: 'bad preimage' }];
    if (req.url === '/v2/invoices/cancel') return [500, { code: 2, message: 'invoice already canceled' }];
    return [404, { message: 'not found' }];
  });
  try {
    const l = new RealLnd({ rest: url, macaroonHex: MAC });
    assert.deepEqual(await l.addHoldInvoice({ hash, valueSat: 2500, memo: 'Blakfire x', expirySec: 900, cltv: 320 }), { bolt11: 'lnbc25u1xyz' });
    assert.deepEqual(calls[0].body, { hash: Buffer.from(hash, 'hex').toString('base64'), value: '2500', memo: 'Blakfire x', expiry: '900', cltv_expiry: '320' });
    assert.equal(calls[0].mac, MAC);
    assert.deepEqual(await l.lookupInvoice(hash), { state: 'ACCEPTED', htlcExpiry: 1320, amtPaidSat: 2500 });
    assert.ok(calls[1].url.endsWith(`payment_hash=${Buffer.from(hash, 'hex').toString('base64url')}%3D`), calls[1].url);
    assert.equal(await l.settleInvoice(preimage), true);
    assert.equal(await l.cancelInvoice(hash), true, 'already cancelled counts as done');
  } finally { srv.close(); }
});

test('RealLnd: payment stream, final status, fee in sats; track of an unknown payment is null', async () => {
  const { srv, calls, url } = await fakeRest((req) => {
    if (req.url === '/v2/router/send') return [200, [{ result: { status: 'IN_FLIGHT' } }, { result: { status: 'SUCCEEDED', fee_msat: '3200' } }], true];
    if (req.url.startsWith('/v2/router/track/') && !/^\/v2\/router\/track\/[A-Za-z0-9_-]{43}%3D\?/.test(req.url)) return [400, { code: 3, message: 'illegal base64 data at input byte 40' }];
    if (req.url.startsWith('/v2/router/track/')) return [200, [{ error: { code: 5, message: "payment isn't initiated" } }], true];
    if (req.url.startsWith('/v1/payreq/')) return [200, { destination: '02' + 'c'.repeat(64), payment_hash: 'd'.repeat(64), num_satoshis: '2480', timestamp: '1800000000', expiry: '3600' }];
    if (req.url === '/v2/router/route/estimatefee') return [200, { routing_fee_msat: '1500', time_lock_delay: '80' }];
    return [404, {}];
  });
  try {
    const l = new RealLnd({ rest: url, macaroonHex: MAC });
    assert.deepEqual(await l.payInvoice({ bolt11: 'lnbc1', feeLimitSat: 20 }), { status: 'SUCCEEDED', feeSat: 4, reason: null });
    assert.equal(calls[0].body.fee_limit_sat, '20'); assert.equal(calls[0].body.no_inflight_updates, true);
    assert.equal(await l.trackPayment('e'.repeat(64)), null);
    const d = await l.decodePayReq('lnbc1');
    assert.equal(d.amount, 2480); assert.equal(d.expires_at, 1800003600000);
    assert.equal(await l.estimateFee('02' + 'c'.repeat(64), 2475), 2);
  } finally { srv.close(); }
});

test('FakeLnd: hold invoice lifecycle, payouts, persistence', async () => {
  const file = require('node:path').join(require('node:os').tmpdir(), `bf-fake-${process.pid}.json`);
  let now = 1_800_000_000_000;
  const l = new FakeLnd({ file, now: () => now });
  const pre = crypto.randomBytes(32).toString('hex'); const hash = sha256hex(pre);
  const { bolt11 } = await l.addHoldInvoice({ hash, valueSat: 2500, memo: 'm', expirySec: 900, cltv: 320 });
  assert.ok(bolt11.startsWith('lnfake1'));
  assert.equal((await l.lookupInvoice(hash)).state, 'OPEN');
  await assert.rejects(l.settleInvoice(pre), /still open/);
  l.simPay(hash, 1000);
  assert.deepEqual(await l.lookupInvoice(hash), { state: 'ACCEPTED', htlcExpiry: 1320, amtPaidSat: 2500 });
  const again = new FakeLnd({ file, now: () => now });   // a restart keeps it
  assert.equal(await again.settleInvoice(pre), true);
  assert.equal(await again.settleInvoice(pre), true, 'idempotent');
  await assert.rejects(again.cancelInvoice(hash), /already settled/);
  // Unpaid invoices lapse after their expiry.
  const h2 = sha256hex(crypto.randomBytes(32).toString('hex'));
  await l.addHoldInvoice({ hash: h2, valueSat: 1, expirySec: 60, cltv: 320 });
  now += 61_000;
  assert.equal((await l.lookupInvoice(h2)).state, 'CANCELED');
  // Payouts: fee 1 + 0.1 %, fail without enough fee budget or to a 02ff… node; never twice.
  const inv = FakeLnd.makeInvoice({ dest: '02' + 'c'.repeat(64), amount: 2480, now });
  assert.equal((await l.payInvoice({ bolt11: inv.bolt11, feeLimitSat: 3 })).status, 'FAILED');
  const ok = await l.payInvoice({ bolt11: inv.bolt11, feeLimitSat: 20 });
  assert.deepEqual(ok, { status: 'SUCCEEDED', feeSat: 4, reason: null });
  assert.equal((await l.payInvoice({ bolt11: inv.bolt11, feeLimitSat: 20 })).reason, 'FAILURE_REASON_ALREADY_PAID');
  assert.equal((await l.trackPayment(sha256hex(inv.preimage))).status, 'SUCCEEDED');
  const bad = FakeLnd.makeInvoice({ dest: '02ff' + '0'.repeat(62), amount: 100, now });
  assert.equal((await l.payInvoice({ bolt11: bad.bolt11, feeLimitSat: 50 })).status, 'FAILED');
  require('node:fs').unlinkSync(file);
});

test('Lightning Address: private targets refused; staging resolver only knows sim.invalid', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.20', '172.20.0.1', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) assert.equal(privateIp(ip), true, ip);
  for (const ip of ['198.51.100.7', '203.0.113.9', '2001:db8::1']) assert.equal(privateIp(ip), false, ip);
  const r = fakeResolver();
  const b = await r('me@sim.invalid', 2480);
  assert.equal((await new FakeLnd({}).decodePayReq(b)).amount, 2480);
  await assert.rejects(r('me@example.com', 1), /unreachable/);
});

test('RealLnd BOLT12: decode, fetch an invoice, pay it (fee limit never 0)', async () => {
  const hash = 'ab'.repeat(32);
  const { srv, calls, url } = await fakeRest((req, b) => {
    if (req.url === '/v2/offers/decode') return [200, { type: 'offer', for_this_chain: true, valid: true, ours: false, offer: { amount_msat: '0', absolute_expiry: '0' } }];
    if (req.url === '/v2/offers/fetchinvoice') return [200, { bolt12: 'lni1qqqq', invoice: { payment_hash: Buffer.from(hash, 'hex').toString('base64'), amount_msat: b.amount_msat, created_at: '1800000000', relative_expiry: 7200 }, offer_id: 'AA==' }];
    if (req.url === '/v2/offers/pay') return [200, { bolt12: b.invoice, payment_hash: Buffer.from(hash, 'hex').toString('base64'), amount_msat: '2470000', fee_msat: '1500' }];
    return [404, {}];
  });
  try {
    const l = new RealLnd({ rest: url, macaroonHex: MAC });
    assert.deepEqual(await l.decodeBolt12('lno1xyz'), { type: 'offer', forThisChain: true, valid: true, error: null, ours: false, amountMsat: 0, absoluteExpiry: 0 });
    const inv = await l.fetchInvoice({ offer: 'lno1xyz', amountMsat: 2470000, payerNote: 'Blakfire order x' });
    assert.deepEqual(inv, { bolt12: 'lni1qqqq', hash, amountMsat: 2470000, expiresAt: 1800007200000 });
    assert.deepEqual(calls[1].body, { offer: 'lno1xyz', amount_msat: '2470000', payer_note: 'Blakfire order x', timeout_seconds: 30 });
    assert.deepEqual(await l.payOffer({ invoice: 'lni1qqqq', feeLimitMsat: 0 }), { status: 'SUCCEEDED', hash, feeSat: 2 });
    assert.equal(calls[2].body.fee_limit_msat, '1', '0 would mean the default limit');
    assert.equal(calls[2].body.invoice, 'lni1qqqq'); assert.equal(calls[2].body.offer, undefined, 'never pays the offer directly (that would fetch a second invoice)');
  } finally { srv.close(); }
});

test('FakeLnd BOLT12: offers decode, invoices for the amount asked, fee budget respected', async () => {
  const l = new FakeLnd({});
  const offer = FakeLnd.makeOffer({ dest: '02' + 'c'.repeat(64) });
  assert.match(offer, /^lno1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/);
  assert.equal((await l.decodeBolt12(offer)).valid, true);
  const other = await l.decodeBolt12(FakeLnd.makeOffer({ dest: '02' + 'c'.repeat(64), chain: 'other' }));
  assert.equal(other.forThisChain, false); assert.equal(other.valid, false);
  const inv = await l.fetchInvoice({ offer, amountMsat: 2_470_000 });
  assert.equal(inv.amountMsat, 2_470_000); assert.ok(inv.bolt12.startsWith('lni1'));
  await assert.rejects(l.payOffer({ invoice: inv.bolt12, feeLimitMsat: 1000 }), /payment failed/);
  assert.equal((await l.trackPayment(inv.hash)).status, 'FAILED');
  const inv2 = await l.fetchInvoice({ offer, amountMsat: 2_470_000 });
  assert.deepEqual(await l.payOffer({ invoice: inv2.bolt12, feeLimitMsat: 30_000 }), { status: 'SUCCEEDED', hash: inv2.hash, feeSat: 4 });
  assert.equal((await l.trackPayment(inv2.hash)).status, 'SUCCEEDED');
});
