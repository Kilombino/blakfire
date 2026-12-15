'use strict';
// Lightning Address (LUD-16 / LUD-06) for seller payouts: ask the address's server for an invoice
// of an exact amount. Only https, only public addresses (the name must not resolve to a private,
// loopback or link-local IP), small responses, short timeouts. If the server says which chain it
// is on ("chain" field, as our own zap server does) it must be Bitcoin BLAKE2b.
//
// realResolver(address, amountSat) -> bolt11. fakeResolver: for staging, addresses at
// "*.sim.invalid" get a FakeLnd invoice; anything else fails as unreachable.

const dns = require('node:dns').promises;
const net = require('node:net');
const { FakeLnd } = require('./lnd');

class LnurlError extends Error {}

function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  return s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80') || s.startsWith('::ffff:');
}

async function getJson(url, maxBytes = 64 * 1024) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.port && u.port !== '443') throw new LnurlError('Lightning Address server must use https on port 443');
  const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw new LnurlError('Lightning Address domain does not resolve');
  if (addrs.some((a) => privateIp(a.address))) throw new LnurlError('Lightning Address domain points to a private address');
  const r = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' } });
  const text = await r.text();
  if (text.length > maxBytes) throw new LnurlError('Lightning Address server answer too large');
  let j; try { j = JSON.parse(text); } catch (e) { throw new LnurlError('Lightning Address server answer is not JSON'); }
  if (j.status === 'ERROR') throw new LnurlError(`Lightning Address server: ${String(j.reason || 'error').slice(0, 100)}`);
  if (!r.ok) throw new LnurlError(`Lightning Address server: HTTP ${r.status}`);
  return j;
}

async function realResolver(address, amountSat) {
  const [name, domain] = address.split('@');
  const meta = await getJson(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(name)}`);
  if (meta.tag !== 'payRequest' || typeof meta.callback !== 'string') throw new LnurlError('Not a Lightning Address pay endpoint');
  if (meta.chain && meta.chain !== 'bitcoin-blake2b') throw new LnurlError('This Lightning Address is for another network');
  const msat = amountSat * 1000;
  if (!(msat >= Number(meta.minSendable) && msat <= Number(meta.maxSendable))) throw new LnurlError(`Amount outside what the address accepts (${Math.ceil(meta.minSendable / 1000)}–${Math.floor(meta.maxSendable / 1000)} sats)`);
  const cb = new URL(meta.callback);
  cb.searchParams.set('amount', String(msat));
  const inv = await getJson(cb.toString());
  if (typeof inv.pr !== 'string' || inv.pr.length > 2000) throw new LnurlError('No invoice from the Lightning Address server');
  return inv.pr;
}

function fakeResolver({ now = () => Date.now() } = {}) {
  return async (address, amountSat) => {
    const [name, domain] = address.split('@');
    if (!/(^|\.)sim\.invalid$/.test(domain)) throw new LnurlError('Lightning Address server unreachable (staging only knows *@sim.invalid)');
    // The destination is derived from the name; names starting with "fail" get a node that
    // never receives (to test payout failures).
    const dest = name.startsWith('fail') ? `02ff${'00'.repeat(31)}` : `02${require('node:crypto').createHash('sha256').update(address).digest('hex')}`;
    return FakeLnd.makeInvoice({ dest, amount: amountSat, now: now() }).bolt11;
  };
}

module.exports = { realResolver, fakeResolver, LnurlError, privateIp };
