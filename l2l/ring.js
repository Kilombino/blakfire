'use strict';
// Lightning2Lightning rings: a stored state machine, with no I/O (the caller passes the clock,
// the node stats and the random source), so every transition can be unit-tested.
//
//   open ──(last seat taken)──> opening ──(every member opened)──────────────> complete
//     │                            └──(open deadline + grace passed, someone missing)──> failed
//     ├──(fill deadline passed)──> expired
//     └──(creator cancels)───────> cancelled
//
// While open, nodes join and leave. When the last seat is taken the order is shuffled and fixed,
// and each member must open a channel of at least `capacity` to the next one (the last to the
// first) within `open_days`. A 2-node ring is "I open X to you, you open X back".
// Whether a member opened is never declared by anyone: it is read from the chain (see chain.js).

const LIMITS = {
  minSize: 2,
  maxSize: 5,
  minCapacity: 20_000,            // sats
  maxCapacity: 1_000_000_000,     // 10 BTC
  maxFillDays: 30,
  maxOpenDays: 14,
  maxReqChannels: 10_000,
  maxReqCapacity: 100_000_000_000,
  maxReqAgeDays: 3650,
  minCommitDays: 7,
  maxCommitDays: 365,
  note: 280,
};
const DEFAULTS = { size: 3, fill_days: 7, open_days: 3, commit_days: 30 };
// A forced close before the commitment is a penalty for the member who opened that channel, but
// only once the member who received it confirms it; unconfirmed, it is dropped after this long.
const PENALTY_CONFIRM_MS = 30 * 86400 * 1000;
// After the open deadline we keep looking for a few hours: a channel only shows up in the
// graph after 6 confirmations, its announcement and the next indexer run.
const GRACE_MS = 6 * 3600 * 1000;
const MAX_EVENTS = 200;
const DAY = 86400 * 1000;

class RingError extends Error {
  constructor(code, message, extra) { super(message); this.code = code; this.extra = extra; }
}

const FORBIDDEN = new RegExp('[\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u2069\\uFEFF]');
function cleanNote(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new RingError('bad_ring', 'note: must be text', { field: 'note' });
  let s = v.normalize('NFC').replace(/\r\n?/g, '\n');
  if (FORBIDDEN.test(s)) throw new RingError('bad_ring', 'note: contains control or invisible characters', { field: 'note' });
  if (/[<>]/.test(s)) throw new RingError('bad_ring', 'note: plain text only, < and > are not allowed', { field: 'note' });
  s = s.split('\n').map((l) => l.replace(/[ \t]+$/g, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if ([...s].length > LIMITS.note) throw new RingError('bad_ring', `note: too long (max ${LIMITS.note} characters)`, { field: 'note' });
  if (s.split('\n').length > 6) throw new RingError('bad_ring', 'note: too many lines (max 6)', { field: 'note' });
  return s || undefined;
}

function int(field, v, min, max, dflt) {
  if (v === undefined || v === null || v === '') {
    if (dflt === undefined) throw new RingError('bad_ring', `${field}: missing`, { field });
    return dflt;
  }
  const n = typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v.trim()) : v;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RingError('bad_ring', `${field}: must be a whole number from ${min} to ${max}`, { field });
  return n;
}

// Checks what a node sends to create a ring; returns only the known fields.
function validateParams(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RingError('bad_ring', 'ring: missing', { field: 'ring' });
  const allowed = ['size', 'capacity', 'min_channels', 'min_capacity', 'min_age_days', 'min_score', 'fill_days', 'open_days', 'commit_days', 'note'];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) throw new RingError('bad_ring', `${k}: this field cannot be set`, { field: k });
  return {
    size: int('size', input.size, LIMITS.minSize, LIMITS.maxSize, DEFAULTS.size),
    capacity: int('capacity', input.capacity, LIMITS.minCapacity, LIMITS.maxCapacity),
    min_channels: int('min_channels', input.min_channels, 0, LIMITS.maxReqChannels, 0),
    min_capacity: int('min_capacity', input.min_capacity, 0, LIMITS.maxReqCapacity, 0),
    min_age_days: int('min_age_days', input.min_age_days, 0, LIMITS.maxReqAgeDays, 0),
    min_score: int('min_score', input.min_score, 0, 100, 0),
    fill_days: int('fill_days', input.fill_days, 1, LIMITS.maxFillDays, DEFAULTS.fill_days),
    open_days: int('open_days', input.open_days, 1, LIMITS.maxOpenDays, DEFAULTS.open_days),
    commit_days: int('commit_days', input.commit_days, LIMITS.minCommitDays, LIMITS.maxCommitDays, DEFAULTS.commit_days),
    note: cleanNote(input.note),
  };
}

// stats: {in_graph, channels, capacity, age_days, score} of the node, from the graph and the
// reputation. Returns the requirements it does not meet (empty = may join).
function unmet(ring, stats) {
  // Logging in already proved the node is in the Lightning graph; a node that is not in Nodex's
  // snapshot yet just counts as 0 channels, 0 capacity and 0 days.
  const r = ring.req; const out = [];
  if (r.min_channels && !((stats?.channels || 0) >= r.min_channels)) out.push({ req: 'min_channels', need: r.min_channels, have: stats?.channels || 0 });
  if (r.min_capacity && !((stats?.capacity || 0) >= r.min_capacity)) out.push({ req: 'min_capacity', need: r.min_capacity, have: stats?.capacity || 0 });
  if (r.min_age_days && !((stats?.age_days || 0) >= r.min_age_days)) out.push({ req: 'min_age_days', need: r.min_age_days, have: Math.floor(stats?.age_days || 0) });
  if (r.min_score && !((stats?.score ?? 0) >= r.min_score)) out.push({ req: 'min_score', need: r.min_score, have: stats?.score ?? 0 });
  return out;
}

function event(ring, now, kind, extra = {}) {
  ring.events.push({ t: now, kind, ...extra });
  if (ring.events.length > MAX_EVENTS) ring.events.splice(0, ring.events.length - MAX_EVENTS);
}

function createRing({ id, creator, params, now, stats }) {
  const p = validateParams(params);
  const ring = {
    id, v: 1, created_at: now, creator,
    size: p.size, capacity: p.capacity,
    req: { min_channels: p.min_channels, min_capacity: p.min_capacity, min_age_days: p.min_age_days, min_score: p.min_score },
    // min_lifetime_days: the commitment, how long each ring channel must stay open.
    fill_days: p.fill_days, open_days: p.open_days, min_lifetime_days: p.commit_days,
    fill_deadline: now + p.fill_days * DAY,
    ...(p.note ? { note: p.note } : {}),
    state: 'open',
    members: [],
    order: null, filled_at: null, filled_height: null, open_deadline: null,
    assignments: [],
    confirmations: {},
    events: [],
  };
  const miss = unmet(ring, stats);
  if (miss.length) throw new RingError('not_eligible', 'Your node does not meet the requirements you set.', { unmet: miss });
  ring.members.push({ pk: creator, joined_at: now });
  event(ring, now, 'created', { pk: creator });
  return ring;
}

const isMember = (ring, pk) => ring.members.some((m) => m.pk === pk);

function shuffle(list, rand) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// The last seat was taken: fix the order and who opens to whom.
function fill(ring, now, height, rand) {
  ring.order = shuffle(ring.members.map((m) => m.pk), rand);
  ring.filled_at = now;
  ring.filled_height = Number.isSafeInteger(height) ? height : null;
  ring.open_deadline = now + ring.open_days * DAY;
  ring.assignments = ring.order.map((from, i) => ({ from, to: ring.order[(i + 1) % ring.order.length], status: 'pending' }));
  ring.state = 'opening';
  event(ring, now, 'full', { order: ring.order });
}

// rand(n) -> integer in [0, n). height: chain tip when the ring fills (channels funded before it
// do not count). Returns {filled}.
function join(ring, pk, { now, stats, height, rand }) {
  if (ring.state !== 'open') throw new RingError('not_open', 'This ring is not taking members any more.');
  if (now > ring.fill_deadline) throw new RingError('not_open', 'This ring is past its deadline to fill.');
  if (isMember(ring, pk)) throw new RingError('already_member', 'Your node is already in this ring.');
  if (ring.members.length >= ring.size) throw new RingError('full', 'This ring is full.');
  const miss = unmet(ring, stats);
  if (miss.length) throw new RingError('not_eligible', 'Your node does not meet this ring\'s requirements.', { unmet: miss });
  ring.members.push({ pk, joined_at: now });
  event(ring, now, 'joined', { pk });
  if (ring.members.length === ring.size) { fill(ring, now, height, rand); return { filled: true }; }
  return { filled: false };
}

function leave(ring, pk, { now }) {
  if (!isMember(ring, pk)) throw new RingError('not_member', 'Your node is not in this ring.');
  if (ring.state !== 'open') throw new RingError('locked', 'The ring is full: members can no longer leave.');
  if (pk === ring.creator) return cancel(ring, pk, { now });
  ring.members = ring.members.filter((m) => m.pk !== pk);
  event(ring, now, 'left', { pk });
  return { cancelled: false };
}

function cancel(ring, pk, { now }) {
  if (pk !== ring.creator) throw new RingError('not_creator', 'Only the node that created the ring can cancel it.');
  if (ring.state !== 'open') throw new RingError('locked', 'The ring is full: it can no longer be cancelled.');
  ring.state = 'cancelled';
  ring.closed_at = now;
  event(ring, now, 'cancelled', { pk });
  return { cancelled: true };
}

// Open rings past their fill deadline. No penalty for anyone.
function expire(ring, now) {
  if (ring.state !== 'open' || now <= ring.fill_deadline) return false;
  ring.state = 'expired';
  ring.closed_at = now;
  event(ring, now, 'expired');
  return true;
}

// The receiving member says which of the ambiguous channels its predecessor opened (only used
// when the chain cannot tell who funded it). It is a statement of fact about one channel, it
// carries no score of its own, and only the receiver of that assignment can make it.
function confirm(ring, pk, rootId, { now }) {
  if (ring.state !== 'opening') throw new RingError('not_opening', 'Nothing to confirm in this ring now.');
  const a = ring.assignments.find((x) => x.to === pk && x.status === 'pending');
  if (!a) throw new RingError('nothing_to_confirm', 'No pending channel towards your node in this ring.');
  if (!/^\d{1,20}$/.test(String(rootId))) throw new RingError('bad_channel', 'Give the channel id (a number).');
  ring.confirmations[String(rootId)] = a.from;
  event(ring, now, 'confirmed', { pk, from: a.from, channel: String(rootId) });
  return a;
}

// Apply what the chain shows. matches: {assignmentIndex: channel} where channel =
// {id, short_id, capacity, block, opened_at (seconds), proof}. Returns the transitions, for alerts.
function settle(ring, now, matches = {}) {
  const out = [];
  if (ring.state !== 'opening') return out;
  for (const [i, ch] of Object.entries(matches)) {
    const a = ring.assignments[Number(i)];
    if (!a || a.status !== 'pending') continue;
    a.status = 'opened';
    a.channel = { ...ch };
    a.seen_at = now;
    event(ring, now, 'opened', { pk: a.from, to: a.to, channel: ch.id, proof: ch.proof });
    out.push({ kind: 'opened', a });
  }
  const pending = ring.assignments.filter((a) => a.status === 'pending');
  if (!pending.length) {
    ring.state = ring.assignments.some((a) => a.status === 'missed') ? 'failed' : 'complete';
    ring.closed_at = now;
    event(ring, now, ring.state);
    out.push({ kind: ring.state });
    return out;
  }
  if (now > ring.open_deadline + GRACE_MS) {
    for (const a of pending) {
      a.status = 'missed';
      event(ring, now, 'missed', { pk: a.from, to: a.to });
      out.push({ kind: 'missed', a });
    }
    ring.state = 'failed';
    ring.closed_at = now;
    event(ring, now, 'failed');
    out.push({ kind: 'failed' });
  }
  return out;
}

// Follow-up of an opened channel: still open, closed, how and when. life: {alive, closed_at,
// close_type: 'mutual'|'force'|'unknown'}. Returns the new facts, for alerts.
function track(ring, idx, life, now) {
  const a = ring.assignments[idx];
  if (!a || a.status !== 'opened' || !a.channel || a.channel.closed_at) return null;
  if (life.alive) return null;
  // Chain times (opened_at, closed_at) are in seconds; ring times are in milliseconds.
  a.channel.closed_at = life.closed_at || Math.floor(now / 1000);
  a.channel.close_type = life.close_type || 'unknown';
  const lived = (a.channel.closed_at - (a.channel.opened_at || 0)) * 1000;
  a.channel.early = lived < commitDays(ring) * DAY;
  // Closed after the commitment, or cooperatively (both ends signed): no penalty for anyone.
  // Forced before it: a penalty for the opener, pending until the receiver confirms it.
  if (a.channel.early && a.channel.close_type === 'force') a.channel.penalty = { status: 'pending', until: now + PENALTY_CONFIRM_MS };
  event(ring, now, a.channel.early ? 'closed_early' : 'closed', { pk: a.from, to: a.to, channel: a.channel.id, close_type: a.channel.close_type, ...(a.channel.penalty ? { penalty: 'pending' } : {}) });
  return { kind: a.channel.penalty ? 'penalty_pending' : a.channel.early ? 'closed_early' : 'closed', a };
}

const commitDays = (ring) => ring.min_lifetime_days || DEFAULTS.commit_days; // rings older than the field: 30

// The receiver of a force-closed channel applies the opener's penalty or forgives it.
function judgePenalty(ring, pk, channelId, accept, { now }) {
  const a = (ring.assignments || []).find((x) => x.channel && String(x.channel.id) === String(channelId));
  if (!a || a.channel.penalty?.status !== 'pending') throw new RingError('no_penalty', 'No penalty waiting for confirmation on that channel.');
  if (a.to !== pk) throw new RingError('not_receiver', 'Only the member who received that channel can confirm the penalty.');
  if (now > a.channel.penalty.until) throw new RingError('no_penalty', 'That penalty expired without confirmation.');
  a.channel.penalty = { ...a.channel.penalty, status: accept ? 'confirmed' : 'forgiven', at: now };
  event(ring, now, accept ? 'penalty_confirmed' : 'penalty_forgiven', { pk, to: a.from, channel: a.channel.id });
  return a;
}

// Penalties not confirmed in time count as forgiven.
function expirePenalties(ring, now) {
  const out = [];
  for (const a of ring.assignments || []) {
    if (a.channel?.penalty?.status === 'pending' && now > a.channel.penalty.until) {
      a.channel.penalty = { ...a.channel.penalty, status: 'forgiven', expired: true, at: now };
      event(ring, now, 'penalty_forgiven', { pk: a.to, to: a.from, channel: a.channel.id, expired: true });
      out.push(a);
    }
  }
  return out;
}

// What everyone may see about a ring.
function publicRing(ring) {
  const { confirmations, ...rest } = ring;
  return { ...rest, members: ring.members.map((m) => ({ pk: m.pk, joined_at: m.joined_at })) };
}

module.exports = { LIMITS, DEFAULTS, GRACE_MS, PENALTY_CONFIRM_MS, RingError, validateParams, unmet, createRing, join, leave, cancel, expire, confirm, settle, track, judgePenalty, expirePenalties, commitDays, publicRing, isMember };
