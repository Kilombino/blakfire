'use strict';
// What the chain says about Blakfire channels. Same sources as Lightning2Lightning (Nodex's
// graph.json/closed.json/uptime.json and the mempool API), plus an optional overlay: in staging
// and tests a simulated piece of chain (extra nodes, channels, transactions, blocks) is laid over
// the real data, so a whole order can run without anyone opening a real channel.
//
// How a channel is accepted (see docs/blakfire-api.md, "Channel verification"):
//   1. Announced channel: Nodex's graph has a channel between seller and buyer of at least the
//      ordered size, funded in a block after the one the order was paid at, not used by another
//      order or L2L ring, and whose funding coins are not traced to the buyer. The graph only
//      has a channel after 6 confirmations + its announcement + the next indexer run.
//   2. Buyer confirmation: the seller gives the funding outpoint; it must have at least one
//      confirmation in a block after the payment, be a P2WSH or P2TR output of at least the
//      ordered size, and be unspent. Then the buyer, whose node sees the channel, confirms. This
//      also covers private (unannounced) channels. The chain alone cannot tie a P2WSH output to
//      two node keys (the funding keys are not the node keys), hence the buyer's word.

const fs = require('node:fs');
const C = require('../l2l/chain');

class ChainSource {
  // opts: {graphFile, closedFile, uptimeFile, mempoolApi, overlayFile?}
  constructor(opts) {
    this.o = opts;
    this.idx = null; this.idxKey = '';
    this.up = null; this.upKey = '';
    this.txCache = new Map();
    this.overlay = null;
    if (opts.overlayFile) this.loadOverlay();
  }

  readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; } }
  mtime(f) { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } }

  // ---------- overlay (staging/tests only) ----------
  loadOverlay() {
    this.overlay = { nodes: [], channels: [], closed: {}, txs: {}, uptime: {}, height_add: 0, seq: 0, ...this.readJson(this.o.overlayFile, {}) };
  }
  saveOverlay() {
    fs.writeFileSync(this.o.overlayFile + '.tmp', JSON.stringify(this.overlay), { mode: 0o600 });
    fs.renameSync(this.o.overlayFile + '.tmp', this.o.overlayFile);
    this.idx = null; this.up = null;
  }

  index() {
    const key = `${this.mtime(this.o.graphFile)}:${this.mtime(this.o.closedFile)}`;
    if (!this.idx || key !== this.idxKey) {
      const g = this.readJson(this.o.graphFile, { nodes: [], channels: [] });
      const closed = this.readJson(this.o.closedFile, {});
      if (this.overlay) {
        const pks = new Set(this.overlay.nodes.map((n) => n.pk));
        g.nodes = [...(g.nodes || []).filter((n) => !pks.has(n.pk)), ...this.overlay.nodes];
        g.channels = [...(g.channels || []), ...this.overlay.channels];
        Object.assign(closed, this.overlay.closed);
      }
      this.idx = C.buildIndex(g, closed);
      this.idxKey = key;
    }
    return this.idx;
  }

  uptime() {
    const key = String(this.mtime(this.o.uptimeFile));
    if (!this.up || key !== this.upKey) {
      this.up = this.readJson(this.o.uptimeFile, { nodes: {} });
      if (this.overlay) this.up.nodes = { ...(this.up.nodes || {}), ...this.overlay.uptime };
      this.upKey = key;
    }
    return this.up;
  }

  async fetchTx(txid) {
    if (!/^[0-9a-f]{64}$/.test(String(txid))) return null;
    if (this.overlay?.txs[txid]) return this.overlay.txs[txid];
    if (this.txCache.has(txid)) return this.txCache.get(txid);
    const r = await fetch(`${this.o.mempoolApi}/api/tx/${txid}`, { signal: AbortSignal.timeout(10000) });
    if (r.status === 404 || r.status === 400) return null;
    if (!r.ok) throw new Error(`tx ${txid.slice(0, 8)}: HTTP ${r.status}`);
    const j = await r.json();
    // Only confirmed transactions are cached: an unconfirmed one may confirm later.
    if (j?.status?.confirmed) {
      if (this.txCache.size > 5000) this.txCache.clear();
      this.txCache.set(txid, j);
    }
    return j;
  }

  async outspent(txid, vout) {
    if (this.overlay?.txs[txid]) return !!this.overlay.txs[txid].spent?.[vout];
    const r = await fetch(`${this.o.mempoolApi}/api/tx/${txid}/outspend/${vout}`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`outspend: HTTP ${r.status}`);
    return !!(await r.json()).spent;
  }

  async tipHeight() {
    let h = null;
    try {
      const r = await fetch(`${this.o.mempoolApi}/api/blocks/tip/height`, { signal: AbortSignal.timeout(5000) });
      const n = Number(await r.text());
      h = Number.isSafeInteger(n) && n > 0 ? n : null;
    } catch (e) { h = null; }
    if (this.overlay) return (h || this.overlay.base_height || 900000) + this.overlay.height_add;
    return h;
  }
}

// ---------- seller stats for the ads table ----------
// uptime share of the last 30 days (Nodex's uptime.json), as in L2L's reputation.
const DAY_S = 86400;
function uptime30(entry, nowMs) {
  if (!entry?.days) return null;
  const from = new Date(nowMs - 29 * DAY_S * 1000).toISOString().slice(0, 10);
  let up = 0; let tries = 0;
  for (const [d, v] of Object.entries(entry.days)) {
    if (d < from || !Array.isArray(v)) continue;
    up += Number(v[0]) || 0; tries += Number(v[1]) || 0;
  }
  return tries ? up / tries : null;
}

// "Looks offline": the node announces addresses, is probed, and the last `n` probes (every 10 min)
// all failed. null = can't tell (no addresses, never probed).
function looksOffline(entry, n = 4) {
  if (!entry || typeof entry.recent !== 'string' || entry.recent.length < n) return null;
  return /^0+$/.test(entry.recent.slice(-n));
}
function looksOnline(entry) {
  if (!entry || typeof entry.recent !== 'string' || entry.recent.length < 2) return null;
  return entry.recent.endsWith('11');
}

// ---------- matching ----------
// Announced channels from seller to buyer that may fulfil the order. claimed: Set of channel ids
// and "txid:vout" already used by another order or ring.
const FILL_SLACK_S = 2 * 3600;
function candidates(o, idx, claimed) {
  const list = idx.byPair.get(C.pairKey(o.seller, o.buyer)) || [];
  return list.filter((l) => {
    if (claimed.has(l.root.id) || claimed.has(`${l.root.txid}:${l.root.vout}`)) return false;
    if (l.capacity < o.size) return false;
    if (o.paid_height && l.block) return l.block > o.paid_height;
    return (l.opened_at || 0) >= Math.floor(o.paid_at / 1000) - FILL_SLACK_S;
  });
}

// Checks the seller's declared funding output. Returns {ok, reason, capacity, block, opened_at}.
async function checkFunding(o, chain, claimed) {
  const f = o.funding;
  if (!f) return { ok: false, reason: 'no_funding' };
  if (claimed.has(`${f.txid}:${f.vout}`)) return { ok: false, reason: 'claimed' };
  const tx = await chain.fetchTx(f.txid);
  if (!tx) return { ok: false, reason: 'tx_unknown' };
  if (!tx.status?.confirmed) return { ok: false, reason: 'unconfirmed' };
  if (o.paid_height && !(tx.status.block_height > o.paid_height)) return { ok: false, reason: 'funded_before_payment' };
  const out = tx.vout?.[f.vout];
  if (!out) return { ok: false, reason: 'no_output' };
  if (!['v0_p2wsh', 'v1_p2tr'].includes(out.scriptpubkey_type)) return { ok: false, reason: 'not_channel_output' };
  if (!(Number(out.value) >= o.size)) return { ok: false, reason: 'too_small' };
  if (await chain.outspent(f.txid, f.vout)) return { ok: false, reason: 'spent' };
  return { ok: true, capacity: Number(out.value), block: tx.status.block_height, opened_at: tx.status.block_time || null };
}

module.exports = { ChainSource, uptime30, looksOffline, looksOnline, candidates, checkFunding, pairKey: C.pairKey, traceFunder: C.traceFunder, closeType: C.closeType };
