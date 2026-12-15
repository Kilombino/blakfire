'use strict';
// Notices to the market's OPERATOR (not to sellers or buyers): orders held, settled and paid out
// (with the routing fee and the leftover kept), cancelled or expired, payouts that need a look,
// limits reached. Every notice is appended to the notify log; with mode "telegram" it is also
// sent to one chat through a bot whose token is read from an env file (only the named variable,
// never logged). Staging uses mode "log".
//
// Config: BLAKFIRE_OPERATOR_NOTIFY=log|telegram, BLAKFIRE_OPERATOR_ENV (file),
// BLAKFIRE_OPERATOR_TOKEN_VAR (variable name in that file), BLAKFIRE_OPERATOR_CHAT (chat id).

const fs = require('node:fs');

class Operator {
  constructor({ mode = 'log', envFile, tokenVar, chat, logFile, log = () => {}, now = () => Date.now(), apiBase = 'https://api.telegram.org' }) {
    Object.assign(this, { mode, envFile, tokenVar, chat, logFile, log, now, apiBase });
    this.once = new Map(); // kind:key -> last time (for "limit reached" notices: at most once an hour)
  }

  token() {
    if (!this.envFile || !/^[A-Z0-9_]{1,64}$/.test(this.tokenVar || '')) return null;
    try {
      for (const line of fs.readFileSync(this.envFile, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*["']?([0-9]{5,15}:[A-Za-z0-9_-]{30,60})["']?\s*$/);
        if (m && m[1] === this.tokenVar) return m[2];
      }
    } catch (e) { /* no file */ }
    return null;
  }

  // kind: short tag; text: the message. onceKey: send this kind+key at most once an hour.
  notify(kind, text, onceKey) {
    if (onceKey !== undefined) {
      const k = `${kind}:${onceKey}`;
      const last = this.once.get(k);
      if (last && this.now() - last < 3600 * 1000) return Promise.resolve(false);
      this.once.set(k, this.now());
    }
    try { fs.appendFileSync(this.logFile, JSON.stringify({ t: new Date(this.now()).toISOString(), pk: 'operator', key: kind, text }) + '\n', { mode: 0o600 }); } catch (e) { /* log only */ }
    if (this.mode !== 'telegram' || !this.chat) return Promise.resolve(false);
    const tok = this.token();
    if (!tok) { this.log('blakfire operator: no bot token'); return Promise.resolve(false); }
    return fetch(`${this.apiBase}/bot${tok}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: this.chat, text: String(text).slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    }).then((r) => { if (!r.ok) this.log('blakfire operator: telegram HTTP', r.status); return r.ok; })
      .catch((e) => { this.log('blakfire operator: telegram failed:', String(e.message).split(tok).join('<token>')); return false; });
  }
}

module.exports = { Operator };
