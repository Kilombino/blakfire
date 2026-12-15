'use strict';
// Lightning2Lightning reputation: a 0–100 score built from what the chain and the uptime prober
// show. Nobody votes; comments are shown next to it but weigh nothing.
//
//   start                                                  50
//   each ring channel opened in time                       +8   (at most +40)
//   each of those kept open for the ring's commitment      +4   (at most +20)
//   each ring channel not opened in time                  −25
//   each Blakfire order the seller declined                −5   (instead of −25 for letting it expire)
//   each ring channel force-closed before the commitment  −20   to the member who OPENED it, and
//        only if the member who received it confirms it (it can forgive instead; unconfirmed
//        for 30 days counts as forgiven)
//   uptime over 30 days                                   −10 … +10  (50 % → 0, 100 % → +10, 0 % → −10)
//
// Closing after the commitment, or cooperatively (both ends sign a cooperative close), costs
// nobody anything. The weights are in WEIGHTS so they can be tuned in one place.

const WEIGHTS = {
  base: 50,
  opened: 8, openedMax: 40,
  kept: 4, keptMax: 20,
  missed: -25,
  declined: -5,      // Blakfire: a seller declining a paid order (instead of letting it expire)
  forced: -20,
  uptimeSpan: 10,
};
const DAY_S = 86400;
const commitDays = (r) => r.min_lifetime_days || 30;

// Share of probes answered over the last 30 days, from Nodex's uptime.json entry (null = never
// measured, e.g. the node announces no address).
function uptime30(entry, nowMs = Date.now()) {
  if (!entry?.days) return null;
  const from = new Date(nowMs - 29 * DAY_S * 1000).toISOString().slice(0, 10);
  let up = 0; let tries = 0;
  for (const [d, v] of Object.entries(entry.days)) {
    if (d < from || !Array.isArray(v)) continue;
    up += Number(v[0]) || 0; tries += Number(v[1]) || 0;
  }
  return tries ? up / tries : null;
}

const chanRow = (c) => (c ? {
  id: c.id, short_id: c.short_id, capacity: c.capacity, proof: c.proof,
  closed_at: c.closed_at || null, close_type: c.close_type || null, early: !!c.early, penalty: c.penalty?.status || null,
} : undefined);

// Every fact about one node across all rings: what it had to open, and the channels it got.
function factsFor(pk, rings, nowS) {
  const f = { opened: 0, kept: 0, missed: 0, declined: 0, forced: 0, pending: 0, penalties_pending: 0, rings: [] };
  for (const r of rings) {
    if (!r.members?.some((m) => m.pk === pk)) continue;
    if (r.state === 'cancelled' || r.state === 'expired') continue; // never filled: nothing to tell
    const mine = (r.assignments || []).find((a) => a.from === pk);
    const theirs = (r.assignments || []).find((a) => a.to === pk);
    const row = { id: r.id, kind: r.kind || 'l2l', state: r.state, size: r.size, capacity: r.capacity, commit_days: commitDays(r), created_at: r.created_at, filled_at: r.filled_at };
    if (mine) {
      row.to = mine.to; row.status = mine.status;
      if (mine.channel) row.channel = chanRow(mine.channel);
      if (mine.status === 'opened') {
        f.opened += 1;
        const c = mine.channel || {};
        const lived = (c.closed_at || nowS) - (c.opened_at || nowS);
        if (!c.early && lived >= commitDays(r) * DAY_S) f.kept += 1;
        if (c.penalty?.status === 'confirmed') f.forced += 1;
        if (c.penalty?.status === 'pending') f.penalties_pending += 1;
      } else if (mine.status === 'missed') f.missed += 1;
      else if (mine.status === 'declined') f.declined += 1;
      else if (mine.status === 'pending') f.pending += 1;
    }
    if (theirs) {
      row.from = theirs.from;
      row.incoming = { status: theirs.status, short_id: theirs.channel?.short_id || null, early: !!theirs.channel?.early, close_type: theirs.channel?.close_type || null, penalty: theirs.channel?.penalty?.status || null };
    }
    f.rings.push(row);
  }
  f.rings.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  return f;
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// facts from factsFor, up = uptime30 (or null). Returns {score, parts}; parts explain the score.
// Pending penalties are not counted.
function score(facts, up) {
  const W = WEIGHTS;
  const parts = [{ k: 'base', pts: W.base }];
  const add = (k, n, pts) => { if (n || pts) parts.push({ k, n, pts }); };
  add('opened', facts.opened, Math.min(W.openedMax, facts.opened * W.opened));
  add('kept', facts.kept, Math.min(W.keptMax, facts.kept * W.kept));
  add('missed', facts.missed, facts.missed * W.missed);
  add('declined', facts.declined, facts.declined * W.declined);
  add('forced', facts.forced, facts.forced * W.forced);
  if (up !== null && up !== undefined) parts.push({ k: 'uptime', v: Math.round(up * 1000) / 1000, pts: Math.round(clamp((up - 0.5) * 2 * W.uptimeSpan, -W.uptimeSpan, W.uptimeSpan)) });
  const total = parts.reduce((s, p) => s + p.pts, 0);
  return { score: clamp(Math.round(total), 0, 100), parts };
}

module.exports = { WEIGHTS, uptime30, factsFor, score };
