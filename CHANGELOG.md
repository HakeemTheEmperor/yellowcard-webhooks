# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - Unreleased

First public release.

### Added

- Webhook signature verification (`X-YC-Signature`, HMAC-SHA256 over the raw
  body) with constant-time comparison on WebCrypto; optional IP allowlist.
- Event names for every documented fiat and custody state, and payload parsing.
- Fast-ack `WebhookReceiver` that stores before acknowledging, deduplicated on
  `(id, status)`.
- `Processor` worker with leases, retries with backoff, dead letters,
  at-least-once delivery with dedupe, and an optional exactly-once mode for
  stores that support it.
- `Reconciler` that recovers missed custody webhooks from the transactions list.
- `YellowCardClient` with `YcHmacV1` request signing, retries and
  `Retry-After`, transaction lookups, the reconciliation report, webhook
  subscriptions and travel-rule callback registration.
- `TravelRuleCallback` for the custody travel-rule callback: verified, fails
  closed, within Yellow Card's 10-second budget.
- Adapters for Express, NestJS and Next.js, and Postgres stores for any
  pg-compatible driver.
- In-memory stores for development and tests.
- Express example, offline end-to-end suite and a sandbox runner.
