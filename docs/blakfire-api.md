# Blakfire liquidity API, version 1

An open protocol for selling inbound Lightning channels, with escrow by a hold invoice and
verification of the channel on chain. Any marketplace or node operator can implement it; this
document describes the wire format and the rules, not one implementation. The reference
implementation runs at `https://nodex.kilombino.com/api/blakfire/v1` on the Bitcoin (BLAKE2b)
Lightning network.

Key words: an **ad** is a seller's standing offer; an **order** is one purchase of one channel;
the **escrow node** is the Lightning node of the marketplace that holds the buyer's payment.

## 1. Overview

1. A seller (a Lightning node) publishes an ad: channel sizes it opens, price per million sats,
   minimum time it keeps the channel open, and how fast it opens.
2. A buyer (another node) picks an ad and a size. The marketplace answers with a **hold invoice**
   of its escrow node for the price. The buyer pays it; the HTLC stays held, not settled.
3. The seller opens a channel of at least the ordered size to the buyer's node.
4. When the channel is verified (section 6), the marketplace settles the hold invoice and pays the
   seller the same amount minus the routing fee of that payout.
5. If no channel is verified before the deadline, the hold invoice is cancelled: the buyer's HTLC
   fails back and the buyer has the money again. The seller gets a reputation penalty.

The marketplace never has custody beyond the time between settling the invoice and paying the
seller. The reference implementation charges no commission.

## 2. Conventions

- Base URL ends in `/v1`. All bodies are JSON (`Content-Type: application/json`), UTF-8.
- Amounts are integers in **sats**. Times are integers in **milliseconds since the Unix epoch**.
- Node identities are 33-byte compressed public keys in lowercase hex (66 characters).
- Ad and order ids are opaque strings (the reference uses 12 hex characters).
- Every answer has `"ok": true|false`. Errors: `{"ok": false, "error": "<code>", "message": "…"}`
  plus optional fields (`field`, `reason`, …). Codes are listed in section 9.
- CORS: every endpoint answers `Access-Control-Allow-Origin: *`; requests never use cookies.
  Write calls carry a bearer token, so they can come from any origin too.
- `GET /` returns a machine-readable description of this API (states, transitions, limits,
  endpoints, errors). Clients should read limits from there instead of hard-coding them.

## 3. Authentication: the node signs

Sellers and buyers are Lightning nodes; they prove it by signing a one-time text with the node key.

```
POST /auth/challenge            {}                                  -> {"text": "...", "expires": "<ISO time>"}
POST /auth/login                {"challenge": text, "signature": s}  -> {"pubkey", "token", "token_type": "Bearer", "expires"}
POST /auth/logout               (auth)                              -> {}
```

`signature` is the zbase32 output of LND `lncli signmessage "<text>"` or Core Lightning
`lightning-cli signmessage "<text>"` (the standard Lightning signed-message format). The server
recovers the public key from the signature; it must be a node of the public Lightning graph. The
token is then sent as `Authorization: Bearer <token>`. A text can be used once, and expires.

## 4. Ads

```json
{
  "id": "3f2a9c0d1e7b",
  "seller": "02…",
  "min_size": 100000,
  "max_size": 5000000,
  "price_ppm": 2500,
  "commit_days": 30,
  "deadline_hours": 6,
  "state": "active",
  "paused_by": null,
  "note": "optional plain text",
  "created_at": 1797300000000,
  "updated_at": 1797300000000,
  "node": { "alias": "…", "capacity": 0, "channels": 0, "uptime30": 0.99, "online": true,
            "fee_avg_ppm": 120, "fee_median_ppm": 50, "score": 58, "address": "host:port" },
  "stats": { "completed": 3, "failed": 0, "waiting_channel": 1 },
  "payout_address": "name@domain"
}
```

| Field | Meaning |
|---|---|
| `min_size`, `max_size` | Channel sizes the seller opens, in sats. |
| `price_ppm` | Price in sats per million sats of channel. |
| `commit_days` | Minimum days the seller keeps the channel open (7–365). Closing it by force before then can cost reputation (section 7). |
| `deadline_hours` | Hours the seller has to open the channel once the order is paid. Must leave the hold invoice well inside its CLTV (section 5). |
| `state` | `active` or `paused`. `paused_by` is `seller` or `auto` (the marketplace paused it because the seller's node looked offline; it resumes when the node answers again). |
| `node` | Facts about the seller's node from the public graph and the marketplace's probes; `score` is a 0–100 reputation, `null` when unknown. |
| `payout_address` | Where the seller's payment goes once the channel is confirmed: a Lightning Address (`name@domain`) or a BOLT12 offer (`lno1…`). Only shown to the seller. Optional: without it the seller gives an invoice per order. |

**Price**: `price = max(1, ceil(size × price_ppm / 1 000 000))`.
**Routing fee cap of the payout**: `fee_cap = min(price, max(10, ceil(price / 100)))`.

```
GET    /ads[?size=N]            active ads; with size, only ads that cover it, each with "quote": {size, price}
GET    /ads/{id}
POST   /ads         (auth)      {"ad": {min_size, max_size?, price_ppm, commit_days?, deadline_hours?, payout_address?, note?}}
PUT    /ads/{id}    (auth)      same body; replaces the terms (orders already made keep theirs)
POST   /ads/{id}/pause   (auth)
POST   /ads/{id}/resume  (auth)
DELETE /ads/{id}    (auth)
GET    /me/ads      (auth)      the caller's ads, paused ones too
```

## 5. Orders

```
POST /orders (auth, buyer)       {"ad": id, "size": N}  -> {"order": {..., "invoice": "<bolt11>"}}
GET  /orders/{id}                order status; more fields for its buyer and seller ("role")
GET  /me/orders (auth)           orders where the caller is buyer or seller
POST /orders/{id}/cancel         (buyer) before payment
POST /orders/{id}/decline        (seller) after payment, before the channel is seen; payment returned
POST /orders/{id}/funding        (seller) {"outpoint": "txid:vout"} of the channel's funding output
POST /orders/{id}/confirm        (buyer) "the channel is open to my node"
POST /orders/{id}/payout-invoice (seller) {"bolt11": "..."} for the payout
POST /orders/{id}/penalty        (buyer) {"accept": true|false} on a forced close before the commitment
```

Orders that were never paid are visible only to their buyer and seller.

### States

| State | Final | Meaning |
|---|---|---|
| `awaiting_payment` | | Hold invoice issued (`invoice`); `pay_by` is the deadline to pay it. |
| `unpaid` | yes | Not paid in time. |
| `cancelled` | yes | Cancelled before payment by the buyer, or after payment with nobody at fault (the held HTLC came close to its expiry, or the escrow node dropped it). Any payment is returned. |
| `paid` | | The buyer's HTLC is held. The seller must open the channel by `open_deadline`; checks continue until `grace_until`. |
| `declined` | yes | The seller declined a paid order; payment returned; small seller penalty. |
| `expired` | yes | No verified channel by `grace_until`; payment returned; the seller missed (forgiven if the channel still appears within `late_window_ms`, with no payout). |
| `channel_seen` | | Channel verified; the invoice is being settled. |
| `awaiting_invoice` | | Settled, but the seller has no working payout destination: the seller must give a BOLT11 invoice within `payout_invoice_range`. |
| `paying` | | Paying the seller. |
| `paid_out` | yes | Seller paid. `payout` = `{amount, fee, unused}`. |
| `payout_failed` | | Automatic payout attempts failed; the operator steps in. The seller may give a new invoice. |

### Transitions

```
awaiting_payment --HTLC held--------------------------> paid
awaiting_payment --pay window over--------------------> unpaid
awaiting_payment --buyer cancels----------------------> cancelled
paid --channel verified-------------------------------> channel_seen --invoice settled--> paying | awaiting_invoice
paid --grace_until passed without channel-------------> expired    (refund, seller penalised)
paid --seller declines--------------------------------> declined   (refund, small penalty)
paid --HTLC within the safety margin of its expiry----> cancelled  (refund, no fault)
awaiting_invoice --seller gives an invoice------------> paying
paying --payment succeeded----------------------------> paid_out
paying --seller invoice failed twice or expired-------> awaiting_invoice
paying --too many failures----------------------------> payout_failed
```

The escrow decision is taken once: an order is either settled or cancelled, never both.

### Timing and CLTV

The hold invoice has a final CLTV delta of `invoice_cltv_blocks` (reference: 320). The buyer's
HTLC is held at most `deadline_hours + grace` (reference: at most 20 h + 2 h). An implementation
must choose these so that the hold time fits inside the CLTV even if blocks come twice as fast as
usual, and must cancel (with no fault) if the held HTLC gets within `cltv_safety_blocks` of its
expiry, before the escrow node would have to force-close the channel it came through.

The pay window (reference: 10 minutes) is also the invoice expiry.

The opening deadline is chosen by the seller in the ad (at most 20 h in the reference). Sellers
should pick one that covers the hours they are away or asleep, and pause their ads when they will
be away longer. A seller who cannot fulfil a paid order should decline it: declining at any time
before the channel is seen refunds the buyer at once and costs a small penalty (reference: −5),
while letting the order expire costs a missed channel (−25) and keeps the buyer's money locked
until the deadline.

**Late channel.** If the seller's channel appears after the order expired (within
`late_window_ms`, reference 7 days), there is no payout (the buyer was refunded and keeps the
channel), but the missed-channel penalty is forgiven.

### Limits against griefing

A held invoice locks an HTLC slot and liquidity on the escrow node's channels until it is settled
or cancelled, so an implementation must bound how many it holds. Reference defaults (all
configurable, published in `GET /` under `limits` and `timing`):

| Limit | Default | Error |
|---|---|---|
| Open orders (unpaid + paid awaiting channel) per buyer node | 3 | `too_many` (409) |
| Open orders in the whole market (unpaid + paid awaiting channel) | 20 | `market_busy` (503) |
| Paid orders waiting for one seller's channel | 5 | `seller_busy` (409) |
| Time to pay an invoice | 10 minutes | the order becomes `unpaid` |
| Price of one order | 5,000,000 sats | `too_large` (400) |
| Payouts in 24 hours | 20,000,000 sats | payouts wait; the operator is told |

## 6. Channel verification

A channel fulfils an order when it goes **from the seller to the buyer**, has **capacity at
least the ordered size**, was **funded after the order was paid**, and has **not been used by
another order**. Two ways to establish it:

1. **Announced channel** (`proof: "graph"`). The public graph shows a channel between the two
   nodes funded in a block after the block height at payment time. If the funding inputs can be
   traced to an earlier transaction of the buyer's wallet, it does not count (the buyer opened
   it). Announced channels appear after 6 confirmations plus gossip; the grace period exists for
   that delay.
2. **Funding outpoint + buyer confirmation** (`proof: "buyer"`). The seller sends the funding
   outpoint. It must be confirmed (1 confirmation is enough) in a block after the payment, be a
   P2WSH (or P2TR) output of at least the ordered size, and be unspent. The buyer then confirms
   (`POST /orders/{id}/confirm`). This also covers unannounced channels. A P2WSH output alone
   does not prove which two nodes own it (the funding keys are not the node keys), so the buyer,
   whose node sees the channel, has to say so; the buyer is the party whose money is held.

Implementations may add sources (for example their own node, when it is one of the two ends).

## 7. After the channel: commitment and reputation

The reference implementation scores nodes 0–100 from on-chain facts, shared with its
Lightning2Lightning channel rings: start 50; +8 per channel opened in time (max +40); +4 per
channel kept for its commitment (max +20); **−5 per declined order**; **−25 per channel not opened
in time** (an expired order; forgiven if the channel comes late); **−20 for a forced close before
the commitment**, applied only if the
buyer confirms it (`POST /orders/{id}/penalty`, 30 days, silence forgives); cooperative closes,
or any close after the commitment, cost nothing; ±10 for uptime. Other implementations may use
their own reputation, but should publish the rule.

## 8. Payout

The seller receives `price − routing fee`. The routing fee is limited to `fee_cap`; the escrow
node never sends more than `price` in total (payout plus fee).

- **Lightning Address**: the marketplace requests an invoice for `price − fee_limit`, where
  `fee_limit` is its fee estimate for that destination (first attempt) or `fee_cap` (retries).
  Any part of `fee_limit` not spent by the route (`unused`) is reported on the order.
- **BOLT12 offer** (`lno1…`): checked when the ad is saved: it must decode as a valid offer for the
  marketplace's network, not expired, not the escrow node's own, and either without an amount or
  with one no larger than the ad's smallest payout. For each attempt the marketplace requests an
  invoice (`lni1…`) of exactly `price − fee_limit` from the offer, **stores that invoice and its
  payment hash before paying it**, then pays that invoice (never the offer again, which would
  produce a second invoice). The first attempt uses a small fee budget, retries `fee_cap`. Any
  failure or restart is resolved by looking up the payment hash before another attempt starts.
- **BOLT11 from the seller**: amount within `payout_invoice_range` = `[price − fee_cap, price]`;
  the difference to `price` is the fee limit.

**The escrow node as seller.** When the seller's node is the escrow node itself (`escrow_node` in
`GET /`), settling the hold invoice already puts the sats in the seller's node: there is no payout
(`payout: {internal: true, amount: price, fee: 0, unused: 0}`, `payout_dest: {type: "internal"}`),
and such ads take no `payout_address`.

Every attempt is recorded before it is sent, and an attempt that may still be in flight is
resolved before another one starts, so a seller is never paid twice.

## 9. Errors

| Code | HTTP | When |
|---|---|---|
| `bad_request`, `bad_json`, `bad_ad`, `bad_order`, `bad_outpoint`, `bad_invoice`, `too_large` | 400 | Invalid input (`field` says which). `too_large`: order above the marketplace's current maximum price. |
| `not_logged_in` | 401 | Missing or expired token. |
| `bad_origin`, `bad_csrf` | 403 | Only for the marketplace's own cookie-based site endpoints. |
| `not_buyer`, `not_seller`, `not_receiver` | 403 | Wrong party for that action. |
| `not_found`, `no_penalty` | 404 | |
| `gone` | 410 | Ad deleted. |
| `content_type` | 415 | Not JSON. |
| `not_active`, `own_ad`, `too_many`, `seller_busy`, `wrong_state`, `locked`, `busy`, `funding_not_ok`, `too_small`, `already_paid` | 409 | Not possible in the current state. `funding_not_ok` has `reason`: `no_funding`, `unconfirmed`, `funded_before_payment`, `not_channel_output`, `too_small`, `spent`, `claimed`, `tx_unknown`. |
| `rate_limited` | 429 | Slow down. |
| `disabled`, `lnd_unavailable`, `market_busy` | 503 | Orders closed, the escrow node is not answering, or too many open orders in the market. |

## 10. Security notes for implementers

- Generate the preimage on the escrow side; never accept one from a party.
- Store the decision (settle or cancel) durably before calling the node, and make both calls
  idempotent.
- Use a node credential limited to: add/lookup/settle/cancel hold invoices, decode invoices,
  estimate route fees, send and track payments.
- Give the payment calls zero as a fee limit only if the node reads it as "no fee"; some read it
  as "default limit" (LND's offers API does), so send at least 1 msat there.
- Resolve Lightning Addresses over https only, and refuse names that resolve to private or
  loopback addresses.
- Cap the money at risk: a maximum price per order and a daily payout limit; bound the number
  of held invoices (see "Limits against griefing").
