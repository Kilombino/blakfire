'use strict';
// Operator notices: always logged; to Telegram only in "telegram" mode, token read from an env file
// by variable name and never logged. Run: node --test test/unit/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Operator } = require('../blakfire/operator');

const TOKEN = '123456789:FAKEfakeFAKEfakeFAKEfakeFAKEfake12';

test('log mode: written to the log, nothing sent; limit notices once an hour', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-op-'));
  let now = 1_800_000_000_000;
  const op = new Operator({ mode: 'log', logFile: path.join(dir, 'n.log'), now: () => now });
  assert.equal(await op.notify('paid', 'held'), false);
  await op.notify('cap', 'limit', 'held'); await op.notify('cap', 'limit', 'held');
  now += 3601 * 1000; await op.notify('cap', 'limit', 'held');
  const lines = fs.readFileSync(path.join(dir, 'n.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((l) => [l.pk, l.key]), [['operator', 'paid'], ['operator', 'cap'], ['operator', 'cap']]);
  fs.rmSync(dir, { recursive: true });
});

test('telegram mode: reads only the named variable, sends to the chat, never logs the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-op-'));
  fs.writeFileSync(path.join(dir, 'tokens.env'), `OTHER_TOKEN=999999999:zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz\nBOT_TOKEN=${TOKEN}\n`);
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push({ url: req.url, body: JSON.parse(b) }); res.end('{"ok":true}'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const logs = [];
  const op = new Operator({ mode: 'telegram', envFile: path.join(dir, 'tokens.env'), tokenVar: 'BOT_TOKEN', chat: '42', logFile: path.join(dir, 'n.log'), log: (...a) => logs.push(a.join(' ')), apiBase: `http://127.0.0.1:${srv.address().port}` });
  assert.equal(await op.notify('paid', 'order held'), true);
  assert.equal(got[0].url, `/bot${TOKEN}/sendMessage`); assert.deepEqual(got[0].body.chat_id, '42'); assert.equal(got[0].body.text, 'order held');
  assert.ok(!fs.readFileSync(path.join(dir, 'n.log'), 'utf8').includes(TOKEN));
  const noTok = new Operator({ mode: 'telegram', envFile: path.join(dir, 'tokens.env'), tokenVar: 'MISSING', chat: '42', logFile: path.join(dir, 'n.log'), log: (...a) => logs.push(a.join(' ')) });
  assert.equal(await noTok.notify('paid', 'x'), false);
  assert.ok(logs.every((l) => !l.includes(TOKEN)));
  srv.close(); fs.rmSync(dir, { recursive: true });
});
