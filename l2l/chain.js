'use strict';
// What the chain says about ring channels. Reads Nodex's indexer output (graph.json: open
// channels; closed.json: closed channels and the transaction that spent each funding output)
// and, for the few transactions it needs, the mempool API.
//
// A "lineage" is one channel through its splices: a splice gives the channel a new funding
// output and a new id, but for a ring it is still the channel that was opened (its first
// funding is what counts, and it lives until the last one in the chain is closed).

const DAY_S = 86400;
const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
const blockOf = (sid) => (sid ? Number(String(sid).split('x')[0]) || null : null);

function buildIndex(graph, closed) {
  const recs = new Map();
  for (const c of Object.values(closed || {})) {
    if (!c?.id || !c.n1 || !c.n2) continue;
    recs.set(String(c.id), { id: String(c.id), short_id: c.short_id, capacity: Number(c.capacity) || 0, txid: c.txid, vout: c.vout ?? null, created: c.created || null, n1: c.n1, n2: c.n2, alive: false, spent_by: c.spent_by || null, closed_at: c.closed_at || null });
  }
  for (const c of graph?.channels || []) {
    recs.set(String(c.id), { id: String(c.id), short_id: c.short_id, capacity: Number(c.capacity) || 0, txid: c.txid, vout: c.vout ?? null, created: c.created || null, n1: c.n1, n2: c.n2, alive: true, spent_by: null, closed_at: null });
  }
  const byTx = new Map();
  for (const r of recs.values()) if (r.txid) byTx.set(r.txid, r);
  // Splices: the funding output spent by another channel between the same two nodes.
  const next = new Map(); const prev = new Map();
  for (const r of recs.values()) {
    if (r.alive || !r.spent_by) continue;
    const n = byTx.get(r.spent_by);
    if (!n || n.id === r.id || pairKey(n.n1, n.n2) !== pairKey(r.n1, r.n2)) continue;
    next.set(r.id, n); prev.set(n.id, r);
  }
  const lineages = []; const byRoot = new Map(); const byPair = new Map();
  for (const r of recs.values()) {
    if (prev.has(r.id)) continue;
    const ids = [r.id]; let tip = r;
    for (let i = 0; next.has(tip.id) && i < 100; i++) { tip = next.get(tip.id); ids.push(tip.id); }
    const lin = {
      root: r, tip, ids, n1: r.n1, n2: r.n2,
      capacity: r.capacity, block: blockOf(r.short_id), opened_at: r.created,
      alive: tip.alive, closed_at: tip.alive ? null : tip.closed_at, close_txid: tip.alive ? null : tip.spent_by,
    };
    lineages.push(lin); byRoot.set(r.id, lin);
    const k = pairKey(r.n1, r.n2);
    if (!byPair.has(k)) byPair.set(k, []);
    byPair.get(k).push(lin);
  }
  for (const l of byPair.values()) l.sort((a, b) => (a.block || 0) - (b.block || 0) || String(a.root.id).localeCompare(String(b.root.id)));
  // Transactions that put coins in a known node's wallet or took them out of it: channel
  // fundings (the change goes back to the funder) and real closes (they pay both ends).
  const txNodes = new Map();
  const addTx = (txid, n1, n2) => { if (!txid) return; if (!txNodes.has(txid)) txNodes.set(txid, []); txNodes.get(txid).push([n1, n2]); };
  for (const r of recs.values()) addTx(r.txid, r.n1, r.n2);
  for (const l of lineages) if (!l.alive && l.close_txid) addTx(l.close_txid, l.n1, l.n2);
  const nodes = new Map((graph?.nodes || []).map((n) => [n.pk, n]));
  return { lineages, byRoot, byPair, txNodes, nodes, generated: graph?.generated || null };
}

function nodeStats(idx, pk, nowMs = Date.now()) {
  const n = idx.nodes.get(pk);
  if (!n) return { in_graph: false, channels: 0, capacity: 0, age_days: 0, alias: null };
  return {
    in_graph: true, alias: n.alias || null,
    channels: n.channels || 0, capacity: n.capacity || 0,
    age_days: n.first_seen ? Math.max(0, (nowMs / 1000 - n.first_seen) / DAY_S) : 0,
  };
}

// Where to reach a node: its first clearnet address, else its first onion.
function nodeAddress(idx, pk) {
  const s = idx.nodes.get(pk)?.sockets || [];
  return s.find((x) => !x.includes('.onion')) || s[0] || null;
}

// Who put the coins into a channel's funding transaction. The inputs are walked back (first
// input, up to `hops` transactions) until one is a funding or a close of an earlier channel
// that has exactly one of the two nodes: that node's wallet paid. null when it can't be told.
async function traceFunder(lin, idx, fetchTx, hops = 6) {
  const pair = [lin.n1, lin.n2];
  const tx = await fetchTx(lin.root.txid);
  if (!tx?.vin) return null;
  for (const vin of tx.vin) {
    if (vin.is_coinbase) continue;
    let t = vin.txid;
    for (let hop = 0; hop < hops && t; hop++) {
      const hits = (idx.txNodes.get(t) || []).map(([a, b]) => [a, b].filter((pk) => pair.includes(pk)));
      const one = hits.find((h) => h.length === 1);
      if (one) return one[0];
      if (hits.some((h) => h.length === 2)) break;   // coins from a channel between the same two: unclear
      const pt = await fetchTx(t);
      t = pt?.vin?.[0] && !pt.vin[0].is_coinbase ? pt.vin[0].txid : null;
    }
  }
  return null;
}

// A force close is the broadcast of a commitment transaction, which BOLT 3 marks: locktime
// starts with 0x20 and the input's sequence with 0x80 (they carry the obscured commitment
// number). A cooperative close does not use those values.
function closeType(tx) {
  if (!tx?.vin?.length) return 'unknown';
  const seq = Number(tx.vin[0].sequence);
  const lt = Number(tx.locktime);
  if (!Number.isFinite(seq) || !Number.isFinite(lt)) return 'unknown';
  return (seq >>> 24) === 0x80 && (lt >>> 24) === 0x20 ? 'force' : 'mutual';
}

// Channels a ring assignment may be satisfied by: between the two nodes, big enough, funded
// once the ring was full, and not already used by another assignment (in any ring).
const FILL_SLACK_S = 2 * 3600;   // block times can run ~2 h behind
function candidates(ring, a, idx, claimed) {
  const list = idx.byPair.get(pairKey(a.from, a.to)) || [];
  return list.filter((l) => {
    if (claimed.has(l.root.id)) return false;
    if (l.capacity < ring.capacity) return false;
    // filled_height is the tip when the last seat was taken: that block was already mined.
    if (ring.filled_height && l.block) return l.block > ring.filled_height;
    return (l.opened_at || 0) >= Math.floor(ring.filled_at / 1000) - FILL_SLACK_S;
  });
}

const channelOf = (l, proof) => ({ id: l.root.id, short_id: l.root.short_id, capacity: l.capacity, block: l.block, opened_at: l.opened_at, proof });

// Which pending assignments are now satisfied. funders: Map rootId -> pk | null (from
// traceFunder). Proofs: 'traced' (the funding coins come from that node's wallet), 'confirmed'
// (the chain could not tell, and the receiver said which channel it was), 'assumed' (the chain
// could not tell, but only that member was due to open a channel between those two nodes).
function matchRing(ring, idx, claimed, funders) {
  const out = {};
  if (ring.state !== 'opening') return out;
  const take = (i, l, proof) => { out[i] = channelOf(l, proof); claimed.add(l.root.id); };
  const pend = () => ring.assignments.map((a, i) => [a, i]).filter(([a, i]) => a.status === 'pending' && !out[i]);
  for (const [a, i] of pend()) {
    const l = candidates(ring, a, idx, claimed).find((x) => funders.get(x.root.id) === a.from);
    if (l) take(i, l, 'traced');
  }
  for (const [a, i] of pend()) {
    const l = candidates(ring, a, idx, claimed).find((x) => !funders.get(x.root.id) && ring.confirmations?.[x.root.id] === a.from);
    if (l) take(i, l, 'confirmed');
  }
  for (const [a, i] of pend()) {
    if (out[i]) continue;
    const unknown = candidates(ring, a, idx, claimed).filter((x) => !funders.get(x.root.id) && !ring.confirmations?.[x.root.id]);
    if (!unknown.length) continue;
    const j = ring.assignments.findIndex((b) => b.from === a.to && b.to === a.from);
    const reverseDue = j >= 0 && ring.assignments[j].status === 'pending' && !out[j];
    if (!reverseDue) take(i, unknown[0], 'assumed');
    else if (unknown.length >= 2) { take(i, unknown[0], 'assumed'); take(j, unknown[1], 'assumed'); }
  }
  return out;
}

module.exports = { pairKey, blockOf, buildIndex, nodeStats, nodeAddress, traceFunder, closeType, candidates, matchRing };
