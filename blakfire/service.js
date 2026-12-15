'use strict';
// Blakfire service: an open market for inbound channels on the Bitcoin Lightning
// network, with escrow through a hold invoice of our node and channel checks on chain. The public,
// versioned API is described in docs/blakfire-api.md and served at GET /api/blakfire/v1.
//
// The same handler is mounted twice:
//   /api/blakfire/v1/*                public API: any origin (CORS), no cookies; writes carry
//                                     "Authorization: Bearer <token>" from POST /auth/login
//   <site prefix>/blakfire/v1/*       the host site's own pages: its session cookie + CSRF header,
//                                     same origin only (the login is the directory's own)
//
// State: STATE_DIR/blakfire.json (mode 600; it holds the hold invoices' preimages). Every step
// that talks to LND is recorded before the call and checked again after a restart, so an invoice
// is settled or cancelled exactly once and a seller is never paid twice.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const M = require('./market');
const BC = require('./chain');
const R = require('../l2l/ring');
const REP = require('../l2l/reputation');

const PK_RE = /^0[23][0-9a-f]{64}$/;
const ID_RE = /^[0-9a-f]{12}$/;
const LOOP_MS = 60 * 1000;
const MAX_ADS_PER_SELLER = 3;
const MAX_ADS = 1000;
// Anti-griefing (a held invoice locks an HTLC slot and liquidity on our channels): defaults,
// each can be set in opts (env BLAKFIRE_*; see server.js).
const DEFAULT_CAPS = {
  maxOpenPerBuyer: 3,     // unpaid + paid-awaiting-channel orders of one buyer node
  maxHeld: 20,            // unpaid + paid-awaiting-channel orders in the whole market
  maxOpenPerSeller: 5,    // paid orders waiting for one seller's channel
  payWindowMs: 10 * 60 * 1000,
};
const OPEN_STATES = ['awaiting_payment', 'paid'];
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

const API_VERSION = '1';

class Blakfire {
  // ctx: helpers of the host app {ApiError, send, readBody, checkOrigin, requireSession, getSession,
  //      sessionFromBearer, login: {challenge(ip), verify(text, sig, ip)}, Limiter, auditLog, log,
  //      adminAlert, l2l}
  // opts: {stateDir, chain (ChainSource), lnd, resolveLnAddress, publicBase, rateMult, noLoop,
  //      loopMs, maxOrderSat, maxPayoutDaySat, ordersEnabled, sim, now}
  constructor(ctx, opts) {
    this.ctx = ctx; this.o = opts;
    this.file = path.join(opts.stateDir, 'blakfire.json');
    this.notifyFile = path.join(opts.stateDir, 'blakfire-notify.log');
    this.load();
    this.chain = opts.chain;
    this.lnd = opts.lnd;
    this.clockOffset = 0;
    this.now = opts.now || (() => Date.now() + this.clockOffset);
    this.lock = Promise.resolve();
    this.paying = new Set();      // orders with a payInvoice call running in this process
    this.caps = { ...DEFAULT_CAPS };
    for (const k of Object.keys(DEFAULT_CAPS)) if (Number.isSafeInteger(opts[k]) && opts[k] > 0) this.caps[k] = opts[k];
    // Operator notices (log, and Telegram in production); see operator.js.
    this.op = opts.operator || { notify: () => Promise.resolve(false) };
    const L = ctx.Limiter; const K = opts.rateMult || 1; const H = 3600 * 1000;
    this.limits = { adWrite: new L(30 * K, H), order: new L(10 * K, H), writeIp: new L(120 * K, H), login: new L(10 * K, 10 * 60 * 1000), readIp: new L(600 * K, 10 * 60 * 1000) };
    // Our own node's key: a seller with it is the escrow node itself (no payout). From env, else
    // learnt once from an invoice of ours and kept in the state.
    if (/^0[23][0-9a-f]{64}$/.test(opts.escrowPubkey || '')) this.s.escrow_pubkey = opts.escrowPubkey;
    this.escrowReady = this.learnEscrow().catch((e) => ctx.log('blakfire escrow key:', e.message));
    if (!opts.noLoop) {
      this.timer = setInterval(() => this.loop().catch((e) => ctx.log('blakfire loop failed:', e.stack || e.message)), opts.loopMs || LOOP_MS);
      this.timer.unref();
      setTimeout(() => this.loop().catch((e) => ctx.log('blakfire loop failed:', e.message)), 4000).unref();
    }
  }

  // ---------- state ----------
  load() {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch (e) { s = {}; }
    this.s = { v: 1, ads: {}, orders: {}, funders: {}, closes: {}, ...s };
  }
  save() {
    const tmp = this.file + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify(this.s)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.file);
    this.ctx.l2l?.invalidateScores?.();
  }
  withLock(fn) {
    const p = this.lock.then(fn, fn);
    this.lock = p.catch(() => {});
    return p;
  }
  newId(map) { let id; do { id = crypto.randomBytes(6).toString('hex'); } while (map[id]); return id; }

  // The escrow node's key, read from the destination of a hold invoice it makes (the node macaroon
  // has no GetInfo). Done once: a 1-sat invoice with a random hash, cancelled right away.
  async learnEscrow() {
    if (this.s.escrow_pubkey || !this.lnd) return this.s.escrow_pubkey || null;
    const any = Object.values(this.s.orders).find((o) => o.inv?.bolt11);
    let bolt11 = any?.inv.bolt11;
    if (!bolt11) {
      const hash = sha256hex(crypto.randomBytes(32));
      bolt11 = (await this.lnd.addHoldInvoice({ hash, valueSat: 1, memo: 'Blakfire: node key check', expirySec: 60, cltv: M.INVOICE_CLTV })).bolt11;
      await this.lnd.cancelInvoice(hash).catch(() => {});
    }
    const d = await this.lnd.decodePayReq(bolt11);
    if (!PK_RE.test(d.dest || '')) throw new Error('no destination in our invoice');
    this.s.escrow_pubkey = d.dest; this.save();
    this.ctx.log('blakfire escrow node', d.dest);
    return d.dest;
  }
  isEscrow(pk) { return !!this.s.escrow_pubkey && pk === this.s.escrow_pubkey; }

  // ---------- for Lightning2Lightning ----------
  asRings() { return Object.values(this.s.orders).map(M.asRing); }
  claimedIds() {
    const out = new Set();
    for (const o of Object.values(this.s.orders)) {
      const c = o.assignments[0].channel;
      if (c?.id) out.add(c.id);
      if (c?.txid) out.add(`${c.txid}:${c.vout}`);
    }
    return out;
  }
  // Channels used by L2L rings or by other orders can't count twice.
  claimed(except) {
    const out = new Set();
    for (const o of Object.values(this.s.orders)) {
      if (o === except) continue;
      const c = o.assignments[0].channel;
      if (c?.id) out.add(c.id);
      if (c?.txid) out.add(`${c.txid}:${c.vout}`);
    }
    for (const id of this.ctx.l2l?.claimedIds?.() || []) out.add(id);
    return out;
  }

  // ---------- node stats ----------
  scoreOf(pk) { try { return this.ctx.l2l?.scoreOf(pk)?.score ?? null; } catch (e) { return null; } }
  nodeInfo(pk) {
    const idx = this.chain.index();
    const n = idx.nodes.get(pk);
    const up = this.chain.uptime().nodes?.[pk];
    const u30 = BC.uptime30(up, this.now());
    const off = BC.looksOffline(up);
    return {
      pubkey: pk, alias: n?.alias || null, in_graph: !!n,
      capacity: n?.capacity || 0, channels: n?.channels || 0,
      uptime30: u30 === null ? null : Math.round(u30 * 1000) / 1000,
      online: off === null ? null : !off,
      fee_avg_ppm: Number.isFinite(n?.fee_out?.avg) ? Math.round(n.fee_out.avg) : null,
      fee_median_ppm: Number.isFinite(n?.fee_out?.median) ? n.fee_out.median : null,
      score: this.scoreOf(pk),
      address: (n?.sockets || []).find((x) => !x.includes('.onion')) || n?.sockets?.[0] || null,
    };
  }

  // ---------- views (the public API's JSON) ----------
  adStats(ad) {
    let done = 0; let failed = 0; let open = 0;
    for (const o of Object.values(this.s.orders)) {
      if (o.ad !== ad.id) continue;
      const st = M.asRing(o).state;
      if (st === 'complete') done += 1; else if (st === 'failed') failed += 1; else if (st === 'opening') open += 1;
    }
    return { completed: done, failed, waiting_channel: open };
  }
  adView(ad, viewer) {
    const own = viewer && viewer === ad.seller;
    return {
      id: ad.id, seller: ad.seller, node: this.nodeInfo(ad.seller),
      min_size: ad.min_size, max_size: ad.max_size, price_ppm: ad.price_ppm,
      commit_days: ad.commit_days, deadline_hours: ad.deadline_hours,
      state: ad.state, paused_by: ad.paused_by || null,
      created_at: ad.created_at, updated_at: ad.updated_at,
      ...(ad.note ? { note: ad.note } : {}),
      stats: this.adStats(ad),
      ...(own ? { payout_address: ad.payout_address || null, payout_internal: this.isEscrow(ad.seller) } : {}),
    };
  }
  roleOf(o, pk) { return pk === o.buyer ? 'buyer' : pk === o.seller ? 'seller' : null; }
  orderView(o, viewer) {
    const role = this.roleOf(o, viewer);
    const a = o.assignments[0];
    const c = a.channel;
    const v = {
      id: o.id, ad: o.ad, seller: o.seller, buyer: o.buyer, state: o.state,
      size: o.size, price_ppm: o.price_ppm, price: o.price, fee_cap: o.fee_cap,
      commit_days: o.min_lifetime_days, deadline_hours: o.deadline_hours,
      created_at: o.created_at, pay_by: o.pay_by, paid_at: o.paid_at, open_deadline: o.open_deadline,
      grace_until: o.open_deadline ? o.open_deadline + M.GRACE_MS : null,
      closed_at: o.closed_at || null, refunded: !!o.refunded,
      channel: c ? {
        id: c.id || null, short_id: c.short_id || null, outpoint: c.txid ? `${c.txid}:${c.vout}` : null, capacity: c.capacity,
        proof: c.proof, closed_at: c.closed_at || null, close_type: c.close_type || null, early: !!c.early, penalty: c.penalty?.status || null,
      } : null,
      channel_status: a.status,
      payout: o.payout.done ? { amount: o.payout.done.amount, fee: o.payout.done.fee, unused: o.payout.done.unused, at: o.payout.done.at, ...(o.payout.done.internal ? { internal: true } : {}) } : null,
      events: o.events.map((e) => ({ t: e.t, kind: e.kind, ...(e.proof ? { proof: e.proof } : {}), ...(e.amount != null ? { amount: e.amount, fee: e.fee } : {}), ...(e.reason ? { reason: e.reason } : {}) })),
      nodes: { [o.seller]: this.nodeInfo(o.seller), [o.buyer]: this.nodeInfo(o.buyer) },
    };
    if (role) v.role = role;
    if (role === 'buyer') {
      v.invoice = o.state === 'awaiting_payment' ? o.inv.bolt11 : null;
      v.payment_hash = o.inv.hash;
      v.funding = o.funding ? { outpoint: `${o.funding.txid}:${o.funding.vout}`, check: o.funding.check || null } : null;
      v.can_confirm = o.state === 'paid' && !!o.funding?.check?.ok;
      v.penalty = c?.penalty?.status === 'pending' ? { channel: c.id || `${c.txid}:${c.vout}`, until: c.penalty.until } : null;
    }
    if (role === 'seller') {
      const buyer = v.nodes[o.buyer];
      v.open_to = buyer.address ? `${o.buyer}@${buyer.address}` : o.buyer;
      v.funding = o.funding ? { outpoint: `${o.funding.txid}:${o.funding.vout}`, check: o.funding.check || null } : null;
      const pd = o.payout.dest;
      v.payout_dest = !pd ? null : pd.type === 'internal' ? { type: 'internal' } : pd.type === 'lnaddress' ? { type: 'lnaddress', address: pd.address } : pd.type === 'bolt12' ? { type: 'bolt12', offer: pd.offer } : { type: 'bolt11', amount: pd.amount };
      v.payout_invoice_range = M.invoiceRange(o);
      v.payout_attempts = o.payout.attempts.map((x) => ({ amount: x.amount, fee_limit: x.fee_limit, status: x.status, fee: x.fee ?? null, reason: x.reason || null, at: x.at }));
    }
    return v;
  }

  // Machine-readable description of the API and the order flow (GET /v1).
  describe() {
    return {
      ok: true, name: 'Blakfire', api_version: API_VERSION, network: 'bitcoin-blake2b', unit: 'sat', escrow_node: this.s.escrow_pubkey || null,
      spec: 'docs/blakfire-api.md',
      commission: 0,
      orders_enabled: this.ordersEnabled(),
      price: 'price = max(1, ceil(size * price_ppm / 1000000)) sats',
      payout: 'seller receives price minus the actual routing fee; routing fee <= fee_cap = min(price, max(10, ceil(price / 100)))',
      payout_destinations: ['lnaddress (name@domain)', 'bolt12 (lno1… offer, without amount)', 'bolt11 (invoice given per order, amount within payout_invoice_range)'],
      limits: { ...M.LIMITS, max_order_price: this.o.maxOrderSat || null, max_payout_per_day: this.o.maxPayoutDaySat || null, max_ads_per_seller: MAX_ADS_PER_SELLER, max_open_orders_per_buyer: this.caps.maxOpenPerBuyer, max_open_orders_total: this.caps.maxHeld, max_waiting_per_seller: this.caps.maxOpenPerSeller },
      defaults: M.DEFAULTS,
      timing: { pay_window_ms: this.caps.payWindowMs, grace_ms: M.GRACE_MS, late_window_ms: M.LATE_WINDOW_MS, invoice_cltv_blocks: M.INVOICE_CLTV, cltv_safety_blocks: M.CLTV_SAFETY_BLOCKS },
      reputation: { source: 'Lightning2Lightning', declined: REP.WEIGHTS.declined, missed: REP.WEIGHTS.missed, forced_close_before_commitment: REP.WEIGHTS.forced },
      states: STATES,
      transitions: TRANSITIONS,
      channel_proofs: { graph: 'announced channel seller->buyer in the public graph, funded after payment, >= size, funder not traced to the buyer', buyer: 'seller gave the funding outpoint (>=1 confirmation, after payment, P2WSH/P2TR, >= size, unspent) and the buyer confirmed the channel' },
      auth: { challenge: 'POST /auth/challenge', login: 'POST /auth/login {challenge, signature} -> {token}', header: 'Authorization: Bearer <token>', signature: 'LND signmessage / CLN signmessage (zbase32) of the challenge text by the node key' },
      endpoints: ENDPOINTS,
      errors: ERRORS,
    };
  }

  // ---------- notifications ----------
  fmt(n, lang) { return `${Number(n).toLocaleString(lang === 'es' ? 'es-ES' : 'en-GB')} sats`; }
  fmtDate(ms) { return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'; }
  aliasOf(pk) { return this.chain.index().nodes.get(pk)?.alias || `${pk.slice(0, 12)}…`; }
  orderUrl(id) { return `${this.o.publicBase}/blakfire/order/${id}`; }
  text(lang, key, v) {
    const es = lang === 'es';
    const f = (n) => this.fmt(n, lang);
    const T = {
      new_order: es
        ? `Blakfire: pedido ${v.id} PAGADO. Abre un canal de ${f(v.size)} a ${v.alias}:\n${v.uri}\nPlazo: ${v.deadline}. Recibirás ${f(v.price)} menos la comisión de ruta (máx. ${f(v.cap)}). Debe seguir abierto ${v.days} días.\n${v.url}`
        : `Blakfire: order ${v.id} is PAID. Open a ${f(v.size)} channel to ${v.alias}:\n${v.uri}\nDeadline: ${v.deadline}. You get ${f(v.price)} minus the routing fee (max ${f(v.cap)}). Keep it open ${v.days} days.\n${v.url}`,
      paid: es
        ? `Blakfire: pago de ${f(v.price)} retenido. ${v.alias} tiene hasta ${v.deadline} para abrirte ${f(v.size)}; si no, el pago vuelve a ti.\n${v.url}`
        : `Blakfire: your ${f(v.price)} payment is held. ${v.alias} has until ${v.deadline} to open ${f(v.size)} to you; if not, the payment returns to you.\n${v.url}`,
      channel_seller: es ? `Blakfire: canal del pedido ${v.id} visto. Pago liberado, te lo enviamos ahora.\n${v.url}` : `Blakfire: channel for order ${v.id} seen. Payment released, paying you now.\n${v.url}`,
      channel_buyer: es ? `Blakfire: ${v.alias} te ha abierto el canal del pedido ${v.id}. Pedido cumplido.\n${v.url}` : `Blakfire: ${v.alias} opened the channel of order ${v.id} to you. Order fulfilled.\n${v.url}`,
      need_invoice: es ? `Blakfire: no podemos pagarte el pedido ${v.id} solos. Pega en Nodex una factura de ${f(v.min)} a ${f(v.max)}.\n${v.url}` : `Blakfire: we can't pay order ${v.id} on our own. Paste an invoice of ${f(v.min)} to ${f(v.max)} on Nodex.\n${v.url}`,
      paid_out: es ? `Blakfire: pagados ${f(v.amount)} por el pedido ${v.id} (comisión de ruta ${f(v.fee)}).\n${v.url}` : `Blakfire: paid ${f(v.amount)} for order ${v.id} (routing fee ${f(v.fee)}).\n${v.url}`,
      payout_failed: es ? `Blakfire: el pago del pedido ${v.id} falla. Lo revisamos; puedes pegar otra factura en Nodex.\n${v.url}` : `Blakfire: the payout of order ${v.id} keeps failing. We'll look at it; you can paste another invoice on Nodex.\n${v.url}`,
      expired_buyer: es ? `Blakfire: ${v.alias} no abrió el canal del pedido ${v.id} a tiempo. El pago vuelve a ti.\n${v.url}` : `Blakfire: ${v.alias} did not open the channel of order ${v.id} in time. Your payment returns to you.\n${v.url}`,
      expired_seller: es ? `Blakfire: no abriste el canal del pedido ${v.id} a tiempo. Pedido cancelado, −25 de reputación.\n${v.url}` : `Blakfire: you did not open the channel of order ${v.id} in time. Order cancelled, −25 reputation.\n${v.url}`,
      declined_buyer: es ? `Blakfire: ${v.alias} rechazó el pedido ${v.id}. El pago vuelve a ti.\n${v.url}` : `Blakfire: ${v.alias} declined order ${v.id}. Your payment returns to you.\n${v.url}`,
      cancelled_buyer: es ? `Blakfire: pedido ${v.id} cancelado sin culpa de nadie. El pago vuelve a ti.\n${v.url}` : `Blakfire: order ${v.id} cancelled, nobody's fault. Your payment returns to you.\n${v.url}`,
      cancelled_seller: es ? `Blakfire: pedido ${v.id} cancelado sin culpa de nadie. No abras el canal.\n${v.url}` : `Blakfire: order ${v.id} cancelled, nobody's fault. Do not open the channel.\n${v.url}`,
      paid_internal: es ? `Blakfire: pedido ${v.id} cobrado en tu propio nodo (${f(v.price)}): la factura liquidada ya te pagó.\n${v.url}` : `Blakfire: order ${v.id} collected on your own node (${f(v.price)}): settling the invoice already paid you.\n${v.url}`,
      late_seller: es ? `Blakfire: tu canal del pedido ${v.id} llegó tarde. No hay pago (el comprador ya lo recuperó), pero se te perdona el −25.\n${v.url}` : `Blakfire: your channel for order ${v.id} came late. No payout (the buyer was refunded), but the −25 is forgiven.\n${v.url}`,
      ad_paused: es ? `Blakfire: tu anuncio ${v.id} está en pausa: tu nodo no responde. Vuelve solo cuando responda.\n${v.url}` : `Blakfire: your ad ${v.id} is paused: your node does not answer. It comes back on its own when it does.\n${v.url}`,
      penalty_ask: es ? `Blakfire: el canal del pedido ${v.id} se cerró a la fuerza antes del compromiso. Puedes restar reputación a ${v.alias} o perdonarle en Nodex.\n${v.url}` : `Blakfire: the channel of order ${v.id} was force-closed before the commitment. You can apply a reputation penalty to ${v.alias} or forgive it on Nodex.\n${v.url}`,
    };
    return T[key];
  }
  notify(pk, key, vars) {
    const line = { t: new Date(this.now()).toISOString(), pk, key, text: this.text('en', key, vars) };
    try { fs.appendFileSync(this.notifyFile, JSON.stringify(line) + '\n', { mode: 0o600 }); } catch (e) { /* log only */ }
    return this.ctx.l2l?.sendText?.(pk, (lang) => this.text(lang, key, vars)) || Promise.resolve(false);
  }
  async alert(o, kind) {
    if (kind === 'ad_paused') return this.notify(o.seller, 'ad_paused', { id: o.id, url: `${this.o.publicBase}/blakfire/mine` });
    const url = this.orderUrl(o.id);
    const base = { id: o.id, url, size: o.size, price: o.price, cap: o.fee_cap, days: o.min_lifetime_days };
    const opLine = `${o.id}: ${o.size} sats channel ${this.aliasOf(o.seller)} -> ${this.aliasOf(o.buyer)}, ${o.price} sats`;
    const opText = {
      paid: `Blakfire: order ${opLine} PAID and held. Deadline ${this.fmtDate(o.open_deadline)}.`,
      paid_out: () => (o.payout.done.internal ? `Blakfire: pedido ${opLine} cobrado (tu propio nodo): ${o.price} sats, sin pago ni comisión de ruta.` : `Blakfire: order ${opLine} settled and paid out: ${o.payout.done.amount} sats to the seller, routing fee ${o.payout.done.fee}, leftover kept ${o.payout.done.unused}.`),
      expired: `Blakfire: order ${opLine} EXPIRED (no channel); refunded, seller −25.`,
      declined: `Blakfire: order ${opLine} declined by the seller; refunded, seller −5.`,
      cancelled: `Blakfire: order ${opLine} cancelled (no fault); refunded.`,
      payout_failed: `Blakfire: payout of order ${opLine} failed ${o.payout.attempts.length} times. Needs a look.`,
      late: `Blakfire: order ${opLine}: the channel came late; no payout, seller's −25 forgiven.`,
    }[kind];
    if (opText) this.op.notify(kind, typeof opText === 'function' ? opText() : opText);
    if (kind === 'paid') {
      const b = this.nodeInfo(o.buyer);
      await this.notify(o.seller, 'new_order', { ...base, alias: this.aliasOf(o.buyer), uri: b.address ? `${o.buyer}@${b.address}` : o.buyer, deadline: this.fmtDate(o.open_deadline) });
      await this.notify(o.buyer, 'paid', { ...base, alias: this.aliasOf(o.seller), deadline: this.fmtDate(o.open_deadline) });
    } else if (kind === 'opened') {
      await this.notify(o.seller, 'channel_seller', base);
      await this.notify(o.buyer, 'channel_buyer', { ...base, alias: this.aliasOf(o.seller) });
    } else if (kind === 'need_invoice') {
      await this.notify(o.seller, 'need_invoice', { ...base, ...M.invoiceRange(o) });
    } else if (kind === 'paid_out' && o.payout.done?.internal) {
      await this.notify(o.seller, 'paid_internal', base);
    } else if (kind === 'paid_out') {
      await this.notify(o.seller, 'paid_out', { ...base, amount: o.payout.done.amount, fee: o.payout.done.fee });
    } else if (kind === 'payout_failed') {
      await this.notify(o.seller, 'payout_failed', base);
    } else if (kind === 'expired') {
      await this.notify(o.buyer, 'expired_buyer', { ...base, alias: this.aliasOf(o.seller) });
      await this.notify(o.seller, 'expired_seller', base);
    } else if (kind === 'declined') {
      await this.notify(o.buyer, 'declined_buyer', { ...base, alias: this.aliasOf(o.seller) });
    } else if (kind === 'cancelled') {
      await this.notify(o.buyer, 'cancelled_buyer', base);
      await this.notify(o.seller, 'cancelled_seller', base);
    } else if (kind === 'late') {
      await this.notify(o.seller, 'late_seller', base);
    } else if (kind === 'penalty_pending') {
      await this.notify(o.buyer, 'penalty_ask', { ...base, alias: this.aliasOf(o.seller) });
    }
  }

  // ---------- the loop: invoices, chain, payouts, ads ----------
  ordersEnabled() { return !!this.lnd && this.o.ordersEnabled !== false; }

  async loop({ payouts = true } = {}) {
    const alerts = [];
    await this.withLock(async () => {
      const now = this.now();
      const tip = await this.chain.tipHeight();
      let changed = false;
      for (const o of this.lnd ? Object.values(this.s.orders) : []) {
        try {
          const r = await this.stepOrder(o, now, tip);
          if (r.changed) changed = true;
          for (const k of r.alerts) alerts.push([o, k]);
        } catch (e) {
          this.ctx.log(`blakfire order ${o.id}:`, e.message);
          // A paid order the node can't be asked about keeps the buyer's HTLC held: tell the operator.
          if (['awaiting_payment', 'paid', 'channel_seen'].includes(o.state)) this.op.notify('lnd_error', `Blakfire: order ${o.id} (${o.state}): the node call fails: ${String(e.message).slice(0, 140)}`, o.id);
        }
      }
      if (await this.trackChannels(now, alerts)) changed = true;
      if (await this.lateChannels(now, alerts)) changed = true;
      if (this.autoPause(now, alerts)) changed = true;
      if (changed) this.save();
    });
    if (payouts && this.lnd) await this.payouts(alerts);
    for (const [x, k] of alerts) this.alert(x, k).catch((e) => this.ctx.log('blakfire alert failed:', e.message));
    return alerts.map(([x, k]) => ({ id: x.id, kind: k }));
  }

  // One order, one step at a time; LND calls here are quick (lookups, settle, cancel).
  async stepOrder(o, now, tip) {
    const out = { changed: false, alerts: [] };
    const mark = (k) => { out.changed = true; if (k) out.alerts.push(k); };
    if (o.state === 'awaiting_payment') {
      const inv = await this.lnd.lookupInvoice(o.inv.hash);
      if (inv?.state === 'ACCEPTED') {
        M.markPaid(o, { now, height: tip, htlcExpiry: inv.htlcExpiry });
        mark('paid');
      } else if (!inv || inv.state === 'CANCELED' || now > o.pay_by + 60 * 1000) {
        M.markUnpaid(o, now); mark();
      }
    }
    if (o.state === 'paid') {
      const inv = await this.lnd.lookupInvoice(o.inv.hash);
      if (!inv || inv.state === 'CANCELED') { M.safetyCancel(o, now, 'invoice_cancelled'); o.refunded = true; mark('cancelled'); return out; }
      if (inv.htlcExpiry && o.htlc_expiry !== inv.htlcExpiry) { o.htlc_expiry = inv.htlcExpiry; out.changed = true; }
      if (tip && o.htlc_expiry && tip >= o.htlc_expiry - M.CLTV_SAFETY_BLOCKS) { M.safetyCancel(o, now, 'cltv_safety'); mark('cancelled'); }
      else if (await this.findChannel(o, now)) mark('opened');
      else if (o.funding && !o.funding.check?.ok) {
        const ck = await BC.checkFunding(o, this.chain, this.claimed(o)).catch((e) => ({ ok: false, reason: 'check_failed', error: e.message }));
        if (JSON.stringify(ck) !== JSON.stringify(o.funding.check)) { o.funding.check = { ...ck, at: now }; out.changed = true; }
      }
      if (o.state === 'paid' && M.checkDeadline(o, now)) mark('expired');
    }
    // Decisions are carried out until LND confirms them (idempotent calls).
    if (o.decision === 'settle' && o.state === 'channel_seen') {
      await this.lnd.settleInvoice(o.inv.preimage);
      const inv = await this.lnd.lookupInvoice(o.inv.hash);
      if (inv?.state === 'SETTLED') { M.markSettled(o, now, { internal: this.isEscrow(o.seller) }); mark(o.state === 'awaiting_invoice' ? 'need_invoice' : o.state === 'paid_out' ? 'paid_out' : null); }
    }
    if (o.decision === 'cancel' && !o.refunded) {
      const inv = await this.lnd.lookupInvoice(o.inv.hash);
      if (inv && inv.state !== 'CANCELED') await this.lnd.cancelInvoice(o.inv.hash);
      if (M.markRefunded(o, now)) mark();
    }
    return out;
  }

  // Announced channel seller -> buyer in the graph (see chain.js for the rules).
  async findChannel(o, now) {
    const ch = await this.pickChannel(o);
    if (!ch) return false;
    M.channelSeen(o, ch, now);
    return true;
  }
  async pickChannel(o) {
    const idx = this.chain.index();
    const claimed = this.claimed(o);
    for (const l of BC.candidates(o, idx, claimed)) {
      const id = l.root.id;
      let f = this.s.funders[id];
      if (f === undefined) {
        try { f = await BC.traceFunder(l, idx, (t) => this.chain.fetchTx(t)); } catch (e) { this.ctx.log('blakfire funder trace:', e.message); continue; }
        this.s.funders[id] = f || null;
      }
      if (f === o.buyer) continue; // the buyer's own coins: not the seller's channel
      return { id, short_id: l.root.short_id, txid: l.root.txid, vout: l.root.vout, capacity: l.capacity, block: l.block, opened_at: l.opened_at, proof: 'graph', funder: f === o.seller ? 'traced' : 'unknown' };
    }
    return null;
  }

  // Orders cancelled for lack of a channel whose channel shows up later (graph, or the declared
  // funding output once it checks out): no payout, but the seller's −25 is forgiven.
  async lateChannels(now, alerts) {
    let changed = false;
    // Most recent first: a new channel between the two forgives their latest missed order.
    for (const o of Object.values(this.s.orders).sort((x, y) => (y.closed_at || 0) - (x.closed_at || 0))) {
      const a = o.assignments[0];
      if (o.state !== 'expired' || a.status !== 'missed' || now > (o.closed_at || 0) + M.LATE_WINDOW_MS) continue;
      let ch = await this.pickChannel(o).catch(() => null);
      if (!ch && o.funding) {
        const ck = await BC.checkFunding(o, this.chain, this.claimed(o)).catch(() => null);
        if (ck?.ok) ch = { txid: o.funding.txid, vout: o.funding.vout, capacity: ck.capacity, block: ck.block, opened_at: ck.opened_at, proof: 'funding' };
      }
      if (!ch) continue;
      M.lateChannel(o, ch, now);
      changed = true; alerts.push([o, 'late']);
    }
    return changed;
  }

  // Opened channels: link to the graph once announced, then follow closes (L2L rules).
  async trackChannels(now, alerts) {
    const idx = this.chain.index();
    let changed = false;
    for (const o of Object.values(this.s.orders)) {
      const a = o.assignments[0];
      for (const x of R.expirePenalties(o, now)) { changed = true; void x; }
      if (a.status !== 'opened' || !a.channel || a.channel.closed_at) continue;
      if (!a.channel.id) {
        const lin = (idx.byPair.get(BC.pairKey(o.seller, o.buyer)) || []).find((l) => l.root.txid === a.channel.txid && (l.root.vout == null || l.root.vout === a.channel.vout));
        if (!lin) continue;
        Object.assign(a.channel, { id: lin.root.id, short_id: lin.root.short_id, block: lin.block, opened_at: a.channel.opened_at || lin.opened_at });
        changed = true;
      }
      const lin = idx.byRoot.get(a.channel.id);
      if (!lin || lin.alive) continue;
      let type = this.s.closes[lin.close_txid];
      if (!type && lin.close_txid) {
        try { type = BC.closeType(await this.chain.fetchTx(lin.close_txid)); this.s.closes[lin.close_txid] = type; } catch (e) { continue; }
      }
      const ev = R.track(o, 0, { alive: false, closed_at: lin.closed_at, close_type: type || 'unknown' }, now);
      if (ev) { changed = true; if (ev.kind === 'penalty_pending') alerts.push([o, 'penalty_pending']); }
    }
    return changed;
  }

  autoPause(now, alerts) {
    let changed = false;
    const up = this.chain.uptime().nodes || {};
    for (const ad of Object.values(this.s.ads)) {
      if (ad.state === 'deleted') continue;
      const e = up[ad.seller];
      if (ad.state === 'active' && BC.looksOffline(e) === true) {
        if (M.pauseAd(ad, 'auto', now, 'offline')) { changed = true; alerts.push([ad, 'ad_paused']); }
      } else if (ad.state === 'paused' && ad.paused_by === 'auto' && BC.looksOnline(e) === true) {
        if (M.resumeAd(ad, 'auto', now)) changed = true;
      }
    }
    return changed;
  }

  payoutsLastDay(now) {
    let sum = 0;
    for (const o of Object.values(this.s.orders)) for (const a of o.payout.attempts) if (a.status !== 'failed' && now - a.at < 86400 * 1000) sum += a.amount + a.fee_limit;
    return sum;
  }

  // Payouts run outside the lock (a payment may take a minute). For each order: resolve any
  // in-flight attempt first; never start a new one while one may still succeed.
  async payouts(alerts) {
    for (const o of Object.values(this.s.orders)) {
      if (!['paying', 'awaiting_invoice', 'payout_failed'].includes(o.state) || this.paying.has(o.id)) continue;
      this.paying.add(o.id);
      try { await this.payOne(o, alerts); } catch (e) { this.ctx.log(`blakfire payout ${o.id}:`, e.message); } finally { this.paying.delete(o.id); }
    }
  }

  async payOne(o, alerts) {
    const inflight = o.payout.attempts.find((x) => x.status === 'in_flight');
    if (inflight) {
      const t = await this.lnd.trackPayment(inflight.hash);
      if (t && t.status === 'IN_FLIGHT') return;
      await this.withLock(() => {
        const r = M.finishAttempt(o, inflight.hash, t ? { status: t.status === 'SUCCEEDED' ? 'succeeded' : 'failed', fee: t.feeSat, reason: t.reason } : { status: 'failed', reason: 'not_sent' }, this.now());
        if (r && r.kind !== 'retry') alerts.push([o, r.kind]);
        this.save();
      });
      return;
    }
    // Orders of the escrow node's own ads settled before it was recognised: nothing to pay.
    if (this.isEscrow(o.seller) && !o.payout.done && !o.payout.attempts.some((x) => x.status === 'succeeded')) {
      await this.withLock(() => {
        const t = this.now();
        o.payout.dest = { type: 'internal' };
        o.payout.done = { internal: true, amount: o.price, fee: 0, unused: 0, at: t };
        o.state = 'paid_out'; o.closed_at = t;
        o.events.push({ t, kind: 'paid_out', amount: o.price, fee: 0, internal: true });
        this.save();
      });
      alerts.push([o, 'paid_out']);
      return;
    }
    if (o.state !== 'paying' || o.payout.done) return;
    const now = this.now();
    if (o.next_try_at && now < o.next_try_at) return;
    const fails = o.payout.failures_since_dest || 0;
    // What to pay: an invoice and a routing fee limit with amount + limit <= price.
    let bolt11; let amount; let feeLimit; let via;
    if (o.payout.dest.type === 'bolt12') return this.payOffer(o, alerts, now, fails);
    if (o.payout.dest.type === 'bolt11') {
      bolt11 = o.payout.dest.bolt11; amount = o.payout.dest.amount; feeLimit = o.price - amount; via = 'bolt11';
    } else {
      via = 'lnaddress';
      feeLimit = o.fee_cap;
      if (fails === 0) {
        // First try: ask for price − cap to learn the destination, estimate the fee, and if it is
        // lower ask again for price − (estimate + 10 % margin).
        const probe = await this.o.resolveLnAddress(o.payout.dest.address, o.price - o.fee_cap).catch(() => null);
        const dest = probe ? (await this.lnd.decodePayReq(probe).catch(() => null))?.dest : null;
        const est = dest ? await this.lnd.estimateFee(dest, o.price - o.fee_cap) : null;
        if (est !== null && est !== undefined) feeLimit = Math.min(o.fee_cap, est + Math.max(1, Math.ceil(est / 10)));
      }
      amount = o.price - feeLimit;
      if (amount < 1) { await this.withLock(() => { o.state = 'payout_failed'; o.payout.too_small = true; this.save(); }); alerts.push([o, 'payout_failed']); return; }
      try { bolt11 = await this.o.resolveLnAddress(o.payout.dest.address, amount); } catch (e) {
        await this.withLock(() => {
          o.payout.attempts.push({ hash: `lnurl-${now}`, amount, fee_limit: feeLimit, via, status: 'in_flight', at: now });
          const r = M.finishAttempt(o, `lnurl-${now}`, { status: 'failed', reason: `lnaddress: ${e.message}` }, now);
          o.next_try_at = now + 2 * 60 * 1000 * (o.payout.failures_since_dest || 1);
          if (r && r.kind !== 'retry') alerts.push([o, r.kind]);
          this.save();
        });
        return;
      }
    }
    const d = await this.lnd.decodePayReq(bolt11);
    if (d.amount !== amount || !/^[0-9a-f]{64}$/.test(d.hash || '') || !(d.expires_at > now + 30 * 1000)) {
      await this.withLock(() => { o.payout.attempts.push({ hash: d.hash || `bad-${now}`, amount, fee_limit: feeLimit, via, status: 'in_flight', at: now }); const r = M.finishAttempt(o, d.hash || `bad-${now}`, { status: 'failed', reason: 'invoice amount or expiry not as asked' }, now); if (r && r.kind !== 'retry') alerts.push([o, r.kind]); this.save(); });
      return;
    }
    if (this.o.maxPayoutDaySat && this.payoutsLastDay(now) + amount + feeLimit > this.o.maxPayoutDaySat) {
      if (!o.payout.capped) { o.payout.capped = now; this.op.notify('cap', `Blakfire: daily payout limit (${this.o.maxPayoutDaySat} sats) reached; order ${o.id} waits.`, 'payday'); }
      return;
    }
    // Record first, then pay.
    let started = false;
    await this.withLock(() => {
      if (o.state !== 'paying' || o.payout.attempts.some((x) => x.status === 'in_flight')) return;
      M.startAttempt(o, { hash: d.hash, amount, fee_limit: feeLimit, bolt11, via }, now);
      delete o.payout.capped;
      this.save(); started = true;
    });
    if (!started) return;
    this.ctx.auditLog({ action: 'blakfire-payout-start', order: o.id, amount, fee_limit: feeLimit });
    let res;
    try { res = await this.lnd.payInvoice({ bolt11, feeLimitSat: feeLimit, timeoutSec: 60 }); } catch (e) { this.ctx.log(`blakfire pay ${o.id}:`, e.message); return; } // stays in flight: tracked next round
    if (res.status === 'IN_FLIGHT') return;
    await this.withLock(() => {
      const r = M.finishAttempt(o, d.hash, { status: res.status === 'SUCCEEDED' ? 'succeeded' : 'failed', fee: res.feeSat, reason: res.reason }, this.now());
      if (r?.kind === 'retry') o.next_try_at = this.now() + 2 * 60 * 1000 * (o.payout.failures_since_dest || 1);
      if (r && r.kind !== 'retry') alerts.push([o, r.kind]);
      this.save();
    });
    this.ctx.auditLog({ action: 'blakfire-payout-end', order: o.id, status: res.status, fee: res.feeSat });
  }

  // A BOLT12 payout offer must decode on our node as a valid offer for our chain, not ours, and
  // without an amount, or with one no larger than the smallest payout the ad can make.
  async checkPayoutOffer(adIn) {
    const { ApiError } = this.ctx;
    let p;
    try { p = M.validateAd(adIn); } catch (e) { throw this.apiErr(e); }
    if (!p.payout_address?.startsWith('lno1')) return;
    const bad = (why) => new ApiError(400, 'bad_ad', `payout_address: ${why}`, { field: 'payout_address', reason: why });
    if (!this.lnd?.decodeBolt12) throw bad('BOLT12 offers are not available right now');
    let d;
    try { d = await this.lnd.decodeBolt12(p.payout_address); } catch (e) { throw bad('the offer does not decode'); }
    if (d.type !== 'offer') throw bad('not an offer');
    if (!d.forThisChain) throw bad('the offer is for another network');
    if (!d.valid) throw bad(`the offer is not valid (${String(d.error || 'expired?').slice(0, 80)})`);
    if (d.ours) throw bad('that offer belongs to the escrow node');
    const minPayout = M.priceFor(p.min_size, p.price_ppm) - M.feeCap(M.priceFor(p.min_size, p.price_ppm));
    if (d.amountMsat && d.amountMsat > minPayout * 1000) throw bad(`the offer asks for a fixed ${Math.ceil(d.amountMsat / 1000)} sats, more than the smallest payout of this ad (${minPayout} sats); use an offer without an amount`);
  }

  // BOLT12 payout: fetch an invoice from the seller's offer, record it (with its payment hash)
  // BEFORE paying, then pay that invoice. A restart finds the attempt in flight and tracks the
  // hash first, as for the other payouts. First try with a small routing fee budget, then the cap.
  async payOffer(o, alerts, now, fails) {
    const feeLimit = fails === 0 ? Math.min(o.fee_cap, Math.max(2, Math.ceil(o.price / 1000) + 1)) : o.fee_cap;
    const amount = o.price - feeLimit;
    const failNow = (reason, hash) => this.withLock(() => {
      const h = hash || `bolt12-${now}`;
      o.payout.attempts.push({ hash: h, amount, fee_limit: feeLimit, via: 'bolt12', status: 'in_flight', at: now });
      const r = M.finishAttempt(o, h, { status: 'failed', reason }, now);
      if (r?.kind === 'retry') o.next_try_at = now + 2 * 60 * 1000 * (o.payout.failures_since_dest || 1);
      if (r && r.kind !== 'retry') alerts.push([o, r.kind]);
      this.save();
    });
    if (amount < 1) { await this.withLock(() => { o.state = 'payout_failed'; o.payout.too_small = true; this.save(); }); alerts.push([o, 'payout_failed']); return; }
    if (this.o.maxPayoutDaySat && this.payoutsLastDay(now) + amount + feeLimit > this.o.maxPayoutDaySat) {
      if (!o.payout.capped) { o.payout.capped = now; this.op.notify('cap', `Blakfire: daily payout limit (${this.o.maxPayoutDaySat} sats) reached; order ${o.id} waits.`, 'payday'); }
      return;
    }
    let inv;
    try { inv = await this.lnd.fetchInvoice({ offer: o.payout.dest.offer, amountMsat: amount * 1000, payerNote: `Blakfire order ${o.id}`, timeoutSec: 30 }); } catch (e) {
      await failNow(`bolt12 fetch: ${String(e.message).slice(0, 80)}`); return;
    }
    if (inv.amountMsat !== amount * 1000 || !/^[0-9a-f]{64}$/.test(inv.hash || '') || !(inv.expiresAt > now + 30 * 1000)) {
      await failNow('bolt12 invoice amount or expiry not as asked', /^[0-9a-f]{64}$/.test(inv.hash || '') ? inv.hash : undefined); return;
    }
    let started = false;
    await this.withLock(() => {
      if (o.state !== 'paying' || o.payout.attempts.some((x) => x.status === 'in_flight')) return;
      M.startAttempt(o, { hash: inv.hash, amount, fee_limit: feeLimit, bolt11: inv.bolt12, via: 'bolt12' }, now);
      delete o.payout.capped;
      this.save(); started = true;
    });
    if (!started) return;
    this.ctx.auditLog({ action: 'blakfire-payout-start', order: o.id, amount, fee_limit: feeLimit, via: 'bolt12' });
    let res = null;
    try { res = await this.lnd.payOffer({ invoice: inv.bolt12, feeLimitMsat: feeLimit * 1000, timeoutSec: 60 }); } catch (e) {
      this.ctx.log(`blakfire pay offer ${o.id}:`, String(e.message).slice(0, 160));
    }
    // Whatever PayOffer said, the router's record of the hash decides (it may still settle).
    const t = res?.status === 'SUCCEEDED' ? { status: 'SUCCEEDED', feeSat: res.feeSat } : await this.lnd.trackPayment(inv.hash).catch(() => ({ status: 'IN_FLIGHT' }));
    if (!t || t.status === 'IN_FLIGHT') return; // tracked again next round (null: the node never started it)
    await this.withLock(() => {
      const r = M.finishAttempt(o, inv.hash, { status: t.status === 'SUCCEEDED' ? 'succeeded' : 'failed', fee: t.feeSat, reason: t.reason }, this.now());
      if (r?.kind === 'retry') o.next_try_at = this.now() + 2 * 60 * 1000 * (o.payout.failures_since_dest || 1);
      if (r && r.kind !== 'retry') alerts.push([o, r.kind]);
      this.save();
    });
    this.ctx.auditLog({ action: 'blakfire-payout-end', order: o.id, status: t.status, fee: t.feeSat, via: 'bolt12' });
  }

  // ---------- HTTP ----------
  apiErr(e) {
    const { ApiError } = this.ctx;
    if (e instanceof M.MarketError || e instanceof R.RingError) {
      const st = { bad_ad: 400, bad_order: 400, bad_outpoint: 400, bad_invoice: 400, bad_attempt: 400, not_buyer: 403, not_seller: 403, not_receiver: 403, no_penalty: 404, gone: 410 }[e.code] || 409;
      return new ApiError(st, e.code, e.message, e.extra);
    }
    return e;
  }
  adOr404(id) {
    const ad = ID_RE.test(id || '') ? this.s.ads[id] : null;
    if (!ad || ad.state === 'deleted') throw new this.ctx.ApiError(404, 'not_found', 'No such ad.');
    return ad;
  }
  orderOr404(id, viewer) {
    const o = ID_RE.test(id || '') ? this.s.orders[id] : null;
    // Orders that were never paid are only visible to their two nodes.
    if (!o || (!o.paid_at && !this.roleOf(o, viewer))) throw new this.ctx.ApiError(404, 'not_found', 'No such order.');
    return o;
  }

  // mode: 'public' (/api/blakfire/v1, bearer) or 'site' (the host site's mount, cookie)
  async handle(req, res, sub, url, ip, mode) {
    const { ApiError } = this.ctx;
    const send = (st, obj, h = {}) => this.ctx.send(res, st, obj, { ...(mode === 'public' ? CORS : {}), ...h });
    const m = req.method;
    if (m === 'OPTIONS' && mode === 'public') { res.writeHead(204, { ...CORS, 'Access-Control-Max-Age': '600' }); return res.end(); }
    const parts = sub.split('/').filter(Boolean);
    const [p0, p1, p2] = parts;
    const session = () => (mode === 'public' ? this.ctx.sessionFromBearer(req) : this.ctx.getSession(req));

    if (m === 'GET') {
      if (!this.limits.readIp.allow(ip)) throw new ApiError(429, 'rate_limited', 'Too many requests, wait a few minutes.');
      const viewer = session()?.pubkey || null;
      if (!p0) return send(200, this.describe());
      if (p0 === 'ads' && !p1) {
        const size = url.searchParams.get('size');
        let list = Object.values(this.s.ads).filter((a) => a.state === 'active');
        const n = size && /^\d{1,12}$/.test(size) ? Number(size) : null;
        if (n) list = list.filter((a) => n >= a.min_size && n <= a.max_size);
        const ads = list.map((a) => ({ ...this.adView(a, viewer), ...(n ? { quote: { size: n, price: M.priceFor(n, a.price_ppm) } } : {}) }));
        ads.sort((a, b) => a.price_ppm - b.price_ppm || b.created_at - a.created_at);
        return send(200, { ok: true, api_version: API_VERSION, generated: this.now(), ads }, mode === 'public' ? { 'Cache-Control': 'public, max-age=30' } : {});
      }
      if (p0 === 'ads' && p1 && !p2) return send(200, { ok: true, ad: this.adView(this.adOr404(p1), viewer) });
      if (p0 === 'orders' && p1 && !p2) return send(200, { ok: true, order: this.orderView(this.orderOr404(p1, viewer), viewer) });
      if (p0 === 'me' && !p2 && ['ads', 'orders'].includes(p1)) {
        const s = session();
        if (!s) throw new ApiError(401, 'not_logged_in', 'You are not logged in (or your session expired).');
        if (p1 === 'ads') return send(200, { ok: true, ads: Object.values(this.s.ads).filter((a) => a.seller === s.pubkey && a.state !== 'deleted').map((a) => this.adView(a, s.pubkey)) });
        const list = Object.values(this.s.orders).filter((o) => o.buyer === s.pubkey || o.seller === s.pubkey).sort((a, b) => b.created_at - a.created_at).slice(0, 200);
        return send(200, { ok: true, orders: list.map((o) => this.orderView(o, s.pubkey)) });
      }
      throw new ApiError(404, 'not_found', 'Not found.');
    }

    if (!['POST', 'PUT', 'DELETE'].includes(m)) throw new ApiError(405, 'method', 'Not found.');
    if (!this.limits.writeIp.allow(ip)) throw new ApiError(429, 'rate_limited', 'Too many requests, wait a while.');
    if (mode === 'site') this.ctx.checkOrigin(req);
    const ct = String(req.headers['content-type'] || '');
    if (m !== 'DELETE' && !ct.startsWith('application/json')) throw new ApiError(415, 'content_type', 'Send JSON.');
    const body = await this.ctx.readBody(req);

    // Log in for API clients: the node signs a one-time text; the answer carries a bearer token.
    if (p0 === 'auth' && mode === 'public') {
      if (m === 'POST' && p1 === 'challenge' && !p2) return send(200, { ok: true, ...this.ctx.login.challenge(ip) });
      if (m === 'POST' && p1 === 'login' && !p2) {
        if (!this.limits.login.allow(ip)) throw new ApiError(429, 'rate_limited', 'Too many attempts, wait a few minutes.');
        const r = await this.ctx.login.verify(String(body.challenge || ''), String(body.signature || '').trim(), ip);
        return send(200, { ok: true, pubkey: r.pubkey, token: r.token, token_type: 'Bearer', expires: r.expires });
      }
      if (m === 'POST' && p1 === 'logout' && !p2) {
        const s = session();
        if (s) this.ctx.dropSession(s.hash);
        return send(200, { ok: true });
      }
      throw new ApiError(404, 'not_found', 'Not found.');
    }

    const s = mode === 'public' ? session() : this.ctx.requireSession(req);
    if (!s) throw new ApiError(401, 'not_logged_in', 'Send "Authorization: Bearer <token>" (POST /auth/login).');
    const pk = s.pubkey;
    const now = this.now();

    // ----- ads -----
    if (p0 === 'ads') {
      // The escrow node sells into itself: any payout field is dropped (and never checked).
      if (body.ad && typeof body.ad === 'object' && !Array.isArray(body.ad) && (await this.escrowReady, this.isEscrow(pk))) delete body.ad.payout_address;
      if (!this.limits.adWrite.allow(pk)) throw new ApiError(429, 'rate_limited', 'Too many ad changes, wait a while.');
      if (m === 'POST' && !p1) {
        await this.checkPayoutOffer(body.ad);
        const ad = await this.withLock(() => {
          const mine = Object.values(this.s.ads).filter((a) => a.seller === pk && a.state !== 'deleted');
          if (mine.length >= MAX_ADS_PER_SELLER) throw new ApiError(409, 'too_many', `You already have ${MAX_ADS_PER_SELLER} ads.`);
          if (Object.values(this.s.ads).filter((a) => a.state !== 'deleted').length >= MAX_ADS) throw new ApiError(503, 'busy', 'The market is full, try later.');
          let x;
          try { x = M.createAd({ id: this.newId(this.s.ads), seller: pk, params: body.ad, now }); } catch (e) { throw this.apiErr(e); }
          this.s.ads[x.id] = x; this.save();
          return x;
        });
        this.ctx.auditLog({ action: 'blakfire-ad-created', pubkey: pk, ip, ad: ad.id });
        return send(200, { ok: true, ad: this.adView(ad, pk) });
      }
      const ad = this.adOr404(p1);
      if (ad.seller !== pk) throw new ApiError(403, 'not_seller', 'Only the seller can change this ad.');
      const act = m === 'DELETE' && !p2 ? 'delete' : (m === 'PUT' || m === 'POST') && !p2 ? 'update' : m === 'POST' && ['pause', 'resume'].includes(p2) && !parts[3] ? p2 : null;
      if (!act) throw new ApiError(404, 'not_found', 'Not found.');
      if (act === 'update') await this.checkPayoutOffer(body.ad);
      await this.withLock(() => {
        try {
          if (act === 'update') M.updateAd(ad, body.ad, now);
          else if (act === 'pause') M.pauseAd(ad, 'seller', now);
          else if (act === 'resume') M.resumeAd(ad, 'seller', now);
          else M.deleteAd(ad, now);
        } catch (e) { throw this.apiErr(e); }
        this.save();
      });
      this.ctx.auditLog({ action: `blakfire-ad-${act}`, pubkey: pk, ip, ad: ad.id });
      return send(200, act === 'delete' ? { ok: true, deleted: true } : { ok: true, ad: this.adView(ad, pk) });
    }

    // ----- orders -----
    if (p0 === 'orders' && m === 'POST' && !p1) {
      if (!this.ordersEnabled()) throw new ApiError(503, 'disabled', 'Orders are not open yet.');
      if (!this.limits.order.allow(pk)) throw new ApiError(429, 'rate_limited', 'Too many orders, wait a while.');
      const ad = this.adOr404(String(body.ad || ''));
      let q;
      try { q = M.quote(ad, body.size); } catch (e) { throw this.apiErr(e); }
      if (this.o.maxOrderSat && q.price > this.o.maxOrderSat) throw new ApiError(400, 'too_large', `Orders are limited to ${this.o.maxOrderSat} sats for now.`);
      // Checks, then the invoice (outside the lock: LND), then the order under the lock again.
      const precheck = () => {
        if (ad.state !== 'active') throw new ApiError(409, 'not_active', 'This ad is not taking orders now.');
        if (ad.seller === pk) throw new ApiError(409, 'own_ad', 'You cannot buy from your own ad.');
        const orders = Object.values(this.s.orders);
        const open = orders.filter((o) => OPEN_STATES.includes(o.state));
        if (open.filter((o) => o.buyer === pk).length >= this.caps.maxOpenPerBuyer) throw new ApiError(409, 'too_many', `At most ${this.caps.maxOpenPerBuyer} open orders per node: pay, cancel or wait for the others.`);
        if (open.filter((o) => o.seller === ad.seller && o.state === 'paid').length >= this.caps.maxOpenPerSeller) throw new ApiError(409, 'seller_busy', 'This seller has too many orders waiting for channels; try later.');
        if (open.length >= this.caps.maxHeld) {
          this.op.notify('cap', `Blakfire: limit of ${this.caps.maxHeld} open orders reached; new orders are refused for now.`, 'held');
          throw new ApiError(503, 'market_busy', 'Too many open orders in the market right now; try again later.');
        }
      };
      await this.withLock(precheck);
      const preimage = crypto.randomBytes(32);
      const hash = sha256hex(preimage);
      const id = this.newId(this.s.orders);
      let inv;
      try {
        inv = await this.lnd.addHoldInvoice({ hash, valueSat: q.price, memo: `Blakfire ${id}: ${q.size} sat channel`, expirySec: Math.floor(this.caps.payWindowMs / 1000), cltv: M.INVOICE_CLTV });
      } catch (e) {
        this.ctx.log('blakfire addholdinvoice:', e.message);
        throw new ApiError(503, 'lnd_unavailable', 'Could not make the invoice right now, try again later.');
      }
      let o;
      try {
        o = await this.withLock(() => {
          precheck();
          let x;
          try { x = M.createOrder({ id, ad, buyer: pk, size: q.size, now: this.now(), payWindowMs: this.caps.payWindowMs, inv: { hash, preimage: preimage.toString('hex'), bolt11: inv.bolt11, cltv: M.INVOICE_CLTV } }); } catch (e) { throw this.apiErr(e); }
          this.s.orders[id] = x; this.save();
          return x;
        });
      } catch (e) {
        this.lnd.cancelInvoice(hash).catch(() => {});
        throw e;
      }
      this.ctx.auditLog({ action: 'blakfire-order', pubkey: pk, ip, order: o.id, ad: ad.id, price: o.price });
      return send(200, { ok: true, order: this.orderView(o, pk) });
    }

    if (p0 === 'orders' && p1 && m === 'POST' && p2 && !parts[3]) {
      const o = this.orderOr404(p1, pk);
      if (!['cancel', 'decline', 'funding', 'confirm', 'payout-invoice', 'penalty'].includes(p2)) throw new ApiError(404, 'not_found', 'Not found.');
      let kind = null;
      let decoded = null;
      if (p2 === 'payout-invoice') {
        const b = String(body.bolt11 || '').trim().replace(/^lightning:/i, '');
        if (!b || b.length > 2000) throw new ApiError(400, 'bad_invoice', 'bolt11: missing.');
        try { decoded = await this.lnd.decodePayReq(b); } catch (e) { throw new ApiError(400, 'bad_invoice', 'That is not a valid invoice for this network.'); }
        decoded.bolt11 = b;
      }
      let check = null;
      if (p2 === 'confirm') {
        // Only with a funding output that checks out on chain (or a channel the graph already shows).
        if (o.state === 'paid' && o.funding) check = await BC.checkFunding(o, this.chain, this.claimed(o)).catch((e) => ({ ok: false, reason: 'check_failed', error: e.message }));
      }
      await this.withLock(() => {
        try {
          if (p2 === 'cancel') { M.buyerCancel(o, pk, now); }
          else if (p2 === 'decline') { M.decline(o, pk, now); kind = 'declined'; }
          else if (p2 === 'funding') { M.declareFunding(o, pk, body.outpoint, now); }
          else if (p2 === 'confirm') {
            if (pk !== o.buyer) throw new M.MarketError('not_buyer', 'Only the buyer can confirm the channel.');
            if (o.state !== 'paid') throw new M.MarketError('wrong_state', `Not possible now (order is ${o.state}).`);
            if (!check?.ok) throw new ApiError(409, 'funding_not_ok', o.funding ? `The funding output does not check out yet (${check?.reason}).` : 'The seller has not given the funding output yet.', { reason: check?.reason || 'no_funding' });
            o.funding.check = { ...check, at: now };
            M.channelSeen(o, { txid: o.funding.txid, vout: o.funding.vout, capacity: check.capacity, block: check.block, opened_at: check.opened_at, proof: 'buyer' }, now);
            kind = 'opened';
          } else if (p2 === 'payout-invoice') { M.setPayoutInvoice(o, pk, decoded.bolt11, decoded, now); o.next_try_at = 0; }
          else if (p2 === 'penalty') {
            if (typeof body.accept !== 'boolean') throw new ApiError(400, 'bad_request', 'accept: true (apply the penalty) or false (forgive).');
            const c = o.assignments[0].channel;
            R.judgePenalty(o, pk, String(c?.id || ''), body.accept, { now });
          }
        } catch (e) { throw this.apiErr(e); }
        this.save();
      });
      this.ctx.auditLog({ action: `blakfire-order-${p2}`, pubkey: pk, ip, order: o.id });
      if (kind) this.alert(o, kind).catch(() => {});
      // Carry the change out now (invoice settle/cancel, funding check); payouts run in the background.
      if (['cancel', 'decline', 'confirm', 'funding', 'payout-invoice'].includes(p2)) {
        await this.loop({ payouts: false }).catch((e) => this.ctx.log('blakfire loop:', e.message));
        this.loop().catch((e) => this.ctx.log('blakfire loop:', e.message));
      }
      return send(200, { ok: true, order: this.orderView(o, pk) });
    }
    throw new ApiError(404, 'not_found', 'Not found.');
  }

  // ---------- simulation (staging / tests: fake LND + chain overlay, loopback listener only) ----------
  async simHandle(req, res, route, body) {
    const { ApiError, send } = this.ctx;
    const ov = this.chain.overlay;
    if (!ov || this.lnd.mode !== 'fake') throw new ApiError(404, 'not_found', 'Simulation is off.');
    const orderOf = (id) => { const o = this.s.orders[id]; if (!o) throw new ApiError(404, 'not_found', 'No such order.'); return o; };
    const hex = (n) => crypto.randomBytes(n).toString('hex');
    const tip = async () => this.chain.tipHeight();
    const addNode = (pk, alias, online = true) => {
      if (!PK_RE.test(pk)) throw new ApiError(400, 'bad_pubkey', 'pubkey?');
      ov.nodes = ov.nodes.filter((n) => n.pk !== pk);
      const real = this.chain.index().nodes.get(pk);
      ov.nodes.push({ ...(real || { pk, channels: 3, capacity: 6_000_000, first_seen: Math.floor(this.now() / 1000) - 120 * 86400, fee_out: { avg: 120, median: 50 } }), pk, alias: alias || real?.alias || `sim-${pk.slice(2, 8)}`, sockets: real?.sockets || [`${pk.slice(2, 10)}.sim.invalid:9735`] });
      const days = {}; for (let i = 0; i < 30; i++) days[new Date(this.now() - i * 86400e3).toISOString().slice(0, 10)] = online ? [144, 144] : [0, 144];
      ov.uptime[pk] = { days, recent: (online ? '1' : '0').repeat(12) };
    };
    if (route === '/sim/login') {
      const pk = String(body.pubkey || '');
      if (!this.chain.index().nodes.has(pk) || body.alias) addNode(pk, body.alias);
      this.chain.saveOverlay();
      const sess = this.ctx.createSession(pk);
      return send(res, 200, { ok: true, pubkey: pk, token: sess.token, csrf: sess.csrf });
    }
    if (route === '/sim/node') { addNode(String(body.pubkey || ''), body.alias, body.online !== false); this.chain.saveOverlay(); return send(res, 200, { ok: true }); }
    if (route === '/sim/pay') {
      const o = orderOf(body.order);
      this.lnd.simPay(o.inv.hash, await tip());
      if (body.verify !== false) await this.loop();
      return send(res, 200, { ok: true, state: o.state });
    }
    if (route === '/sim/mine') { ov.height_add += Math.max(1, Math.min(1000, Number(body.blocks) || 1)); this.chain.saveOverlay(); return send(res, 200, { ok: true, tip: await tip() }); }
    if (route === '/sim/channel') {
      // A funding transaction from `funder` (seller by default), mined in a new block; announced
      // (graph) unless announce=false. Returns the outpoint for POST /orders/:id/funding.
      const o = orderOf(body.order);
      const funder = body.funder === 'buyer' ? o.buyer : o.seller;
      const other = '02' + 'ee'.repeat(32);
      ov.height_add += 1;
      const height = await tip();
      const ts = Math.floor(this.now() / 1000);
      const prev = hex(32); const txid = hex(32);
      ov.closed[`sim${prev.slice(0, 12)}`] = { id: `sim${prev.slice(0, 12)}`, short_id: `${height - 500}x9x0`, capacity: 1, txid: prev, vout: 0, created: ts - 86400 * 60, n1: funder, n2: other, spent_by: hex(32), closed_at: ts - 86400 * 30 };
      const capacity = Number(body.capacity) || o.size;
      ov.txs[txid] = { txid, locktime: 0, vin: [{ txid: prev, vout: 0, is_coinbase: false, sequence: 4294967293 }], vout: [{ scriptpubkey_type: body.taproot ? 'v1_p2tr' : 'v0_p2wsh', value: capacity }, { scriptpubkey_type: 'v0_p2wpkh', value: 12345 }], status: { confirmed: true, block_height: height, block_time: ts }, spent: {} };
      let id = null;
      if (body.announce !== false) {
        ov.seq += 1;
        id = String(9_000_000_000_000_000 + ov.seq);
        ov.channels.push({ id, short_id: `${height}x${ov.seq}x0`, capacity, txid, vout: 0, status: 1, created: ts, updated: ts, n1: o.seller, n2: o.buyer });
      }
      this.chain.saveOverlay();
      if (body.verify !== false) await this.loop();
      return send(res, 200, { ok: true, outpoint: `${txid}:0`, channel: id, state: o.state });
    }
    if (route === '/sim/announce') {
      // The unannounced channel of an order gets announced (6 confirmations later).
      const o = orderOf(body.order);
      const c = o.assignments[0].channel || o.funding;
      if (!c?.txid) throw new ApiError(409, 'no_channel', 'No channel.');
      ov.height_add += 6; ov.seq += 1;
      const tx = ov.txs[c.txid];
      const id = String(9_000_000_000_000_000 + ov.seq);
      ov.channels.push({ id, short_id: `${tx.status.block_height}x${ov.seq}x${c.vout}`, capacity: tx.vout[c.vout].value, txid: c.txid, vout: c.vout, status: 1, created: tx.status.block_time, updated: tx.status.block_time, n1: o.seller, n2: o.buyer });
      this.chain.saveOverlay();
      await this.loop();
      return send(res, 200, { ok: true, channel: id });
    }
    if (route === '/sim/close') {
      const o = orderOf(body.order);
      const c = o.assignments[0].channel;
      const ch = c && ov.channels.find((x) => x.id === c.id);
      if (!ch) throw new ApiError(409, 'no_channel', 'No announced channel for that order.');
      ov.channels = ov.channels.filter((x) => x !== ch);
      const closeTx = hex(32);
      const force = body.type === 'force';
      ov.txs[closeTx] = { txid: closeTx, locktime: force ? 0x20123456 : 0, vin: [{ txid: ch.txid, vout: ch.vout, sequence: force ? 0x80654321 : 0xffffffff }], vout: [], status: { confirmed: true } };
      ov.closed[ch.id] = { ...ch, spent_by: closeTx, closed_at: Math.floor(this.now() / 1000) };
      if (ov.txs[ch.txid]) ov.txs[ch.txid].spent = { [ch.vout]: true };
      this.chain.saveOverlay();
      await this.loop();
      return send(res, 200, { ok: true, channel: o.assignments[0].channel });
    }
    if (route === '/sim/offline') { addNode(String(body.pubkey || ''), body.alias, body.online === true); this.chain.saveOverlay(); await this.loop(); return send(res, 200, { ok: true }); }
    if (route === '/sim/clock') { this.clockOffset = Number(body.offset_ms) || 0; if (this.ctx.l2l) this.ctx.l2l.clockOffset = this.clockOffset; return send(res, 200, { ok: true, now: this.now() }); }
    if (route === '/sim/verify') return send(res, 200, { ok: true, alerts: await this.loop() });
    if (route === '/sim/invoice') {
      const pk = String(body.pubkey || '');
      const inv = require('./lnd').FakeLnd.makeInvoice({ dest: PK_RE.test(pk) ? pk : '02' + 'ab'.repeat(32), amount: Number(body.amount) || 1, expirySec: Number(body.expiry) || 3600, now: this.now() });
      return send(res, 200, { ok: true, bolt11: inv.bolt11 });
    }
    if (route === '/sim/offer') {
      // A BOLT12 offer of a (fake) node, for an ad's payout. fail: its invoices never get paid;
      // silent: it never answers invoice requests; chain 'other': for another network.
      const pk = String(body.pubkey || '');
      const dest = body.fail ? `02ff${'00'.repeat(31)}` : body.silent ? `02ee${'00'.repeat(31)}` : (PK_RE.test(pk) ? pk : '02' + 'ab'.repeat(32));
      return send(res, 200, { ok: true, offer: require('./lnd').FakeLnd.makeOffer({ dest, amountMsat: Number(body.amount_msat) || 0, chain: body.chain === 'other' ? 'other' : 'this' }) });
    }
    if (route === '/sim/notifications') {
      let lines = [];
      try { lines = fs.readFileSync(this.notifyFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { lines = []; }
      if (body.pubkey) lines = lines.filter((l) => l.pk === body.pubkey);
      return send(res, 200, { ok: true, notifications: lines.slice(-200) });
    }
    if (route === '/sim/order') { const o = orderOf(body.order); return send(res, 200, { ok: true, order: o, invoice: await this.lnd.lookupInvoice(o.inv.hash), payments: o.payout.attempts.map((a) => this.lnd.s.payments[a.hash] || null) }); }
    throw new ApiError(404, 'not_found', 'Not found.');
  }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Vary': 'Origin',
};

const STATES = {
  awaiting_payment: 'Hold invoice issued; the buyer has pay_window_ms to pay it.',
  unpaid: 'Final. Not paid in time; the invoice was cancelled.',
  cancelled: 'Final. Cancelled before payment by the buyer, or after payment with no fault (the HTLC got close to its expiry); any payment is returned.',
  paid: 'The buyer\'s HTLC is held. The seller must open the channel before open_deadline (checks continue until grace_until).',
  declined: 'Final. The seller declined a paid order (allowed any time before the channel is seen); the payment is returned; the seller gets a small penalty (reputation.declined), much smaller than letting the order expire.',
  expired: 'Final. No channel by grace_until; the payment is returned and the seller gets a missed-channel penalty (forgiven if the channel still shows up within late_window_ms; no payout then).',
  channel_seen: 'The channel was verified; the hold invoice is being settled.',
  settled: 'Invoice settled; payout next.',
  awaiting_invoice: 'Settled, but the seller gave no Lightning Address (or it failed): the seller must submit a BOLT11 invoice within payout_invoice_range.',
  paying: 'Paying the seller (price minus routing fee).',
  paid_out: 'Final. The seller was paid.',
  payout_failed: 'Payout failed repeatedly; handled by the operator. The seller may submit a new invoice.',
};
const TRANSITIONS = [
  ['awaiting_payment', 'paid', 'HTLC accepted (held) by the escrow node'],
  ['awaiting_payment', 'unpaid', 'pay window over'],
  ['awaiting_payment', 'cancelled', 'buyer cancels'],
  ['paid', 'channel_seen', 'channel verified (proof graph or buyer)'],
  ['paid', 'expired', 'grace_until passed without a channel (refund, seller penalised)'],
  ['paid', 'declined', 'seller declines (refund, small penalty)'],
  ['paid', 'cancelled', 'HTLC within cltv_safety_blocks of expiry, or invoice cancelled by the node (refund, no fault)'],
  ['channel_seen', 'paying', 'invoice settled, payout destination known'],
  ['channel_seen', 'awaiting_invoice', 'invoice settled, no payout destination'],
  ['awaiting_invoice', 'paying', 'seller submits a BOLT11 invoice'],
  ['paying', 'paid_out', 'payment succeeded'],
  ['paying', 'awaiting_invoice', 'seller invoice failed twice or expired'],
  ['paying', 'payout_failed', 'too many failed attempts'],
];
const ENDPOINTS = [
  ['GET', '/', 'this description'],
  ['GET', '/ads?size=<sats>', 'active ads with seller node stats; with size, only ads that cover it, plus a price quote'],
  ['GET', '/ads/{id}', 'one ad'],
  ['POST', '/ads', 'auth; create {ad: {min_size, max_size, price_ppm, commit_days, deadline_hours, payout_address? (Lightning Address or BOLT12 offer), note?}}'],
  ['PUT', '/ads/{id}', 'auth, seller; replace the ad terms (only new orders use them)'],
  ['POST', '/ads/{id}/pause', 'auth, seller'],
  ['POST', '/ads/{id}/resume', 'auth, seller'],
  ['DELETE', '/ads/{id}', 'auth, seller'],
  ['GET', '/me/ads', 'auth; your ads, paused ones too'],
  ['GET', '/me/orders', 'auth; orders where you are buyer or seller'],
  ['POST', '/orders', 'auth, buyer; {ad, size} -> order with the hold invoice to pay'],
  ['GET', '/orders/{id}', 'order status (more detail for its buyer and seller)'],
  ['POST', '/orders/{id}/cancel', 'auth, buyer; only before payment'],
  ['POST', '/orders/{id}/decline', 'auth, seller; paid orders'],
  ['POST', '/orders/{id}/funding', 'auth, seller; {outpoint: "txid:vout"} of the channel funding output'],
  ['POST', '/orders/{id}/confirm', 'auth, buyer; the channel is open to my node (needs a funding outpoint that checks out)'],
  ['POST', '/orders/{id}/payout-invoice', 'auth, seller; {bolt11} with amount within payout_invoice_range'],
  ['POST', '/orders/{id}/penalty', 'auth, buyer; {accept: true|false} for a forced close before the commitment'],
  ['POST', '/auth/challenge', 'text to sign with the node key'],
  ['POST', '/auth/login', '{challenge, signature} -> {token}'],
  ['POST', '/auth/logout', 'auth'],
];
const ERRORS = {
  bad_request: 400, bad_json: 400, bad_ad: 400, bad_order: 400, bad_outpoint: 400, bad_invoice: 400, too_large: 400,
  not_logged_in: 401, bad_csrf: 403, bad_origin: 403, not_buyer: 403, not_seller: 403, not_receiver: 403,
  not_found: 404, no_penalty: 404, gone: 410, content_type: 415,
  not_active: 409, own_ad: 409, too_many: 409, seller_busy: 409, wrong_state: 409, locked: 409, busy: 409, funding_not_ok: 409, too_small: 409, already_paid: 409,
  rate_limited: 429, disabled: 503, lnd_unavailable: 503, market_busy: 503,
};

module.exports = { Blakfire, API_VERSION, STATES, TRANSITIONS, ERRORS, CORS };
