<p align="center"><img src="assets/blakfire-1280.webp" alt="Blakfire" width="640"></p>

# Blakfire

An open API for selling inbound Lightning channels, and a reference implementation of it.

A seller publishes an ad (channel sizes, price per million sats, how long the channel stays
open, how fast it is opened). A buyer orders a channel and pays a **hold invoice** of the
marketplace's node. When the chain shows the seller's channel to the buyer, the invoice is
settled and the seller is paid the price minus the routing fee; if the channel does not come in
time, the invoice is cancelled and the buyer's payment returns. The reference charges no
commission.

The goal is a standard that any marketplace or node operator can implement, so that liquidity
sales are not tied to one site.

- **Spec:** [docs/blakfire-api.md](docs/blakfire-api.md) (API v1: ads, orders, states, escrow,
  channel verification, limits, errors).
- **Reference implementation:** the `blakfire/` module (Node.js, no dependencies).

## Layout

| Path | What |
|---|---|
| `blakfire/market.js` | State machine of ads and orders, price and fee-cap math. No I/O. |
| `blakfire/lnd.js` | Lightning adapter: LND REST (hold invoices, payments) and a fake node for tests. |
| `blakfire/lnurl.js` | Lightning Address payouts (https only, no private targets). |
| `blakfire/chain.js` | Channel checks on a Lightning graph snapshot and an Esplora-style API, plus a simulated chain overlay for tests. |
| `blakfire/operator.js` | Notices to the market operator (log, optionally Telegram). |
| `blakfire/service.js` | HTTP handler of the API, the order loop and the payouts. |
| `l2l/` | Shared helpers it builds on: channel index and funder tracing, commitment tracking, and the 0–100 reputation. |
| `test/` | Unit tests (`npm test`). |

`service.js` is meant to be mounted in a host HTTP server, which provides the node-signature
login (sessions and bearer tokens), JSON helpers and rate limiters through the `ctx` object
described at the top of the file.

## Escrow node credentials

Give the service an LND macaroon limited to the calls it makes, for example:

```
lncli bakemacaroon --save_to blakfire.macaroon \
  uri:/invoicesrpc.Invoices/AddHoldInvoice uri:/invoicesrpc.Invoices/LookupInvoiceV2 \
  uri:/invoicesrpc.Invoices/SettleInvoice uri:/invoicesrpc.Invoices/CancelInvoice \
  uri:/lnrpc.Lightning/DecodePayReq uri:/routerrpc.Router/EstimateRouteFee \
  uri:/routerrpc.Router/SendPaymentV2 uri:/routerrpc.Router/TrackPaymentV2
```

Keep it, and any other secret, out of the repository.

## License

Apache-2.0. The Blakfire name and logo identify this project.
