# PRD — `yellowcard-webhook-kit`

A reliability toolkit for receiving and reconciling Yellow Card webhooks in TypeScript.

- **Status:** v1.2. M1–M6 built; the live sandbox run (§11) is pending sandbox credentials.
- **v1.1 changes (11 Dec 2026):** dedupe/queue key is now the **event key** `(id, status)`, not `id` alone (D6); reconciler diffs on terminal status, not mere presence (FR-6); runtime raised to Node 22+ (D7); pre-verification parsing constrained (FR-1); D5 narrowed to correlation only.
- **v1.2 changes (11 Dec 2026, M6):** A9 corrected: Simulate Deposit drives virtual-account (fiat) deposits, not custody; §11 sandbox plan rewritten around what the sandbox can actually trigger, plus an offline end-to-end suite against a simulated API.
- **Doc basis:** verified against Yellow Card's live developer docs (`docs.yellowcard.engineering`) on 10 Dec 2026. Verified facts are in Appendix A; requirements reference them.
- **Note:** unofficial, community project. Must not use Yellow Card's name or logo as branding; README carries a disclaimer.

---

## 1. Summary

Yellow Card notifies integrators of transaction events (deposits landed, sends completed/failed, fiat collections, etc.) via **webhooks**. Per their docs, these are **delivered once, with no retry and no dead-letter path** — if the receiver is down, slow, or errors, the notification is lost permanently. Yellow Card's guidance is to treat webhooks as a low-latency trigger and **reconcile against the Get Transactions API** so a missed event cannot strand a transaction. There is no official TypeScript SDK.

`yellowcard-webhook-kit` is a small, framework-agnostic TypeScript library that implements that guidance as reusable infrastructure: verify → fast-ack → process exactly-once → reconcile. It also ships a correct template for the **travel-rule callback**, a separate synchronous endpoint whose failure aborts a send.

## 2. Problem & context

- **At-most-once delivery.** A single missed webhook silently desynchronizes the integrator's records from Yellow Card's: a transaction that actually settled remains "pending" locally, breaking customer state and reconciliation.
- **No SDK.** Integrators hand-roll signature verification, queuing, idempotency, and reconciliation — error-prone, security-sensitive work repeated per integration.
- **A sharp compliance edge.** The travel-rule callback has a hard 10-second timeout and, on failure, **stops the send**; its contract (lowercase fields, ISO-2 country, header-based key id) is easy to get wrong.

## 3. Goals / non-goals

### Goals

- G1. Make webhook receipt lossless and exactly-once with minimal integrator code.
- G2. Automatically detect and recover events that were never delivered, via reconciliation against the source of truth.
- G3. Provide a correct, fast, well-tested travel-rule callback template.
- G4. Be framework-agnostic with first-class Express, NestJS and Next.js adapters.
- G5. Be provable end-to-end in Yellow Card's sandbox, and unit-testable with zero external dependencies.
- G6. Be safe by default: signature verification, PII/secret redaction, least surprise.

### Non-goals (v1)

- N1. A full outbound API SDK (collections, payouts, rates, channels, conversions). v1 is **receive + reconcile only**, plus the minimal outbound signer the reconciler needs.
- N2. More than one durable store implementation (ship one reference; expose interfaces).
- N3. A dashboard/UI.
- N4. Memo/tag-based or UTXO-vault travel-rule resolution (Yellow Card marks these unsupported).

## 4. Users & use cases

**Primary user:** a backend engineer integrating Yellow Card into a payments/fintech product in TypeScript/Node.

### Use cases

- U1. Receive custody and fiat webhooks without losing any, regardless of handler speed or transient downtime.
- U2. Guarantee a given event is acted on exactly once (no double-crediting).
- U3. Recover automatically from missed webhooks without manual intervention.
- U4. Serve the travel-rule callback correctly so compliant sends are not aborted.
- U5. Authenticate outbound calls to Yellow Card (Get Transactions / reconciliation) correctly.

## 5. Functional requirements

Each requirement has an ID and acceptance criteria (AC). "The payload," "the signature scheme," etc. are defined in Appendix A.

### FR-1 — Webhook signature verification

Verify inbound webhook authenticity.

- Compute `base64(HMAC-SHA256(secret, rawBody))` over the **raw** request body and constant-time compare to the `X-YC-Signature` header.
- Select the secret using the `apiKey` id present in the webhook **payload** (support multiple configured key→secret pairs).
- **Pre-verification parsing is minimal.** Because the key id lives in the unverified body, the body must be parsed before verification. That parse may only extract `apiKey`; no other field is read, acted on, enqueued, or logged until the signature verifies. A missing/non-string `apiKey`, an unknown key id, or unparseable JSON is rejected (non-2xx) without logging the body.
- Optional allowlist check against Yellow Card's static webhook IP(s).
- **AC:** a correctly signed request verifies; a tampered body, wrong key, or bad signature fails; comparison is constant-time; verification runs on the raw bytes, not a re-serialized object; a request with missing/unknown `apiKey` or invalid JSON is rejected and its body never appears in logs.

### FR-2 — Fast-ack receiver

Accept and durably store an event before any business logic runs.

- On receipt: verify (FR-1) → persist the event to the durable **queue** keyed by its **event key** `(id, status)` (D6) → return `2xx` immediately (no body required for custody webhooks).
- Business logic MUST NOT run inline in the request path.
- **AC:** receiver returns 2xx in < ~100 ms regardless of downstream handler latency; if persistence fails, it returns non-2xx (so Yellow Card's response is honest), but a persisted event is never lost thereafter.

### FR-3 — Durable queue (interface + reference)

- Define an `EventQueue` interface (enqueue, lease/claim, ack, release/retry).
- Provide an in-memory implementation (dev/tests) in the core, and one durable reference implementation (Postgres) shipped as a separate entry point / example so the core stays dependency-light (see §16: D3).
- **AC:** enqueue is idempotent on the event key `(id, status)`; events with the same `id` but different `status` (e.g. `created`, `processing`, `complete`) are distinct entries and none is dropped; a leased-but-unacked event becomes visible again after a visibility timeout (crash safety).

### FR-4 — Exactly-once processing

A worker drains the queue and invokes the integrator's handler at-least-once, with an idempotency guarantee.

- Dedupe on the event key `(id, status)` via an `IdempotencyStore` (D6).
- Default contract: at-least-once invocation + dedupe on the event key (handler must be idempotent). Opt-in atomic mode marks the event key processed **in the same transaction** as the handler's effect, available with the Postgres store (see §16: D1).
- **Ordering is not guaranteed.** Live webhooks and reconciler-recovered events for the same `id` can arrive in any order (e.g. `complete` recovered before a late `processing`). The kit passes each through; handlers should treat transaction status as monotonic and ignore a non-terminal status once a terminal one (`complete`/`failed`) has been applied. The README documents this pattern.
- **AC:** delivering the same `(id, status)` twice invokes the handler effect once; `created`, `processing` and `complete` events for the same `id` each invoke the handler exactly once; a crash between effect and mark does not double-apply (re-processing is a no-op).

### FR-5 — Authoritative fetch

Before acting, optionally fetch the authoritative transaction record.

- Call **Get Transaction by id or sequenceId** for fields that populate only as the transfer progresses (`transactionHash`, `networkFee`, `error`).
- **AC:** the handler receives the authoritative record, not just the webhook payload, when this option is enabled.

### FR-6 — Reconciler

Detect and recover events that were never delivered.

- On a configurable schedule, call **Get Transactions** (`GET /business/transactions`, cursor pagination; filter by date range, status, token, vault) and/or **Get Reconciliation Report** (balances per token over a date range).
- **Diff on status, not presence.** For each upstream transaction whose status is **terminal** (`complete` or `failed`), check whether the local processed-ledger holds the event key `(id, <that status>)`. If not, enqueue a recovered event with that key through the same worker path (FR-4), so recovery is exactly-once too. A transaction that appears locally only with an earlier status (e.g. `processing` processed, `complete` webhook missed) **is** a gap.
- Non-terminal upstream statuses (`created`, `processing`) are not recovered; they will be superseded by a terminal status that a later run picks up.
- Recovered events are marked as such (e.g. `source: "reconciler"`) so handlers and metrics can tell them apart from live webhooks.
- Correlate to the integrator's own records via `sequenceId` (D5).
- Backoff on `429`/errors; polling interval and page size configurable.
- **Scope (v1):** custody transactions, the only kind `GET /business/transactions` lists (A7). Fiat recovery is deferred (R7).
- **AC:** given a transaction that completed upstream but was never processed locally, a reconciler run detects the gap and the handler processes it exactly once; given a transaction whose `processing` event was processed but whose `complete` webhook was dropped, a run recovers `complete` exactly once; a fully-reconciled state produces no spurious work.

### FR-7 — Travel-rule callback template

Serve the originator-resolution callback correctly.

- Verify `X-YC-Signature` over the raw body, selecting the secret via the `X-YC-API-Key` **header** (key id in header, unlike webhooks).
- Accept body `{ vaultId }`; look the vault up via an integrator-supplied resolver (index lookup, not scan).
- Respond `200` with `{ firstname, lastname, country }` — **lowercase** keys, `country` ISO-3166-1 alpha-2.
- If the vault owner is unknown, respond **non-2xx with no customer data**.
- Target a response well within the **10-second** timeout.
- **AC:** valid request with a resolvable vault returns the exact lowercase/ISO-2 contract; unknown vault returns non-2xx and leaks no data; invalid signature is rejected before the resolver runs; a simulated slow resolver still responds within budget or fails closed.

### FR-8 — Outbound request signer (`YcHmacV1`)

Sign outbound API calls (needed by FR-5, FR-6).

- Emit `X-YC-Timestamp` (ISO-8601, intended within ±5 min of server time) and `Authorization: YcHmacV1 <apiKeyId>:<signature>`.
- `signature = base64(HMAC-SHA256(secret, message))` where `message = timestamp + path + method` and, for `POST`/`PUT` with a body, `+ base64(sha256(rawBody))`.
- Path includes the `/business` prefix; query string excluded; base64 (not base64url).
- **AC:** the signer matches test vectors computed independently (node:crypto) from the documented construction and authenticates a real sandbox Get Transactions call. Yellow Card publishes no worked example with real values (see A2), so the sandbox call is the definitive check.

### FR-9 — Typed models & event-name normalization

- Typed representations of the fiat and custody payloads, the custody status enum, and a typed result/error model.
- Typed **v2 event enum** plus a **legacy↔v2 normalizer** (e.g. `PAYMENT.* → SEND.*`, `COLLECTION.* → RECEIVE.*`) so handlers can match on canonical names during Yellow Card's migration window.
- **AC:** a legacy event name normalizes to its v2 equivalent; unknown names surface as a typed "unknown" rather than throwing.

### FR-10 — Observability & redaction

- Structured logging with default redaction of signatures, API keys/secrets, and PII fields (names, addresses, `travelRuleData`).
- Metric hook points: events received / verified / deduped / processed / reconciliation-gaps-recovered / callback latency. No hard dependency on any vendor (Datadog etc. via hooks).
- **AC:** no signature, key, or PII appears in logs at default settings; metric hooks fire with correct counts in tests.

### FR-11 — Adapters

- HTTP adapters: Express, NestJS, Next.js route handler. Each documents the raw-body requirement for signature verification.
- **AC:** each adapter wires FR-1/FR-2 correctly and passes the same receiver contract tests; the NestJS adapter is a module (`forRoot`-style).

## 6. Technical requirements & constraints

- **Language/runtime:** TypeScript (strict), Node 22.12+ (built-in `fetch`, global WebCrypto for HMAC). Node 18 and Node 20 are end-of-life (April 2025 and April 2026) and are not supported (D7).
- **Packaging:** dual ESM + CJS; typed exports; tree-shakeable; ideally zero runtime dependencies (optional peer validation lib allowed).
- **Testing:** Vitest. Lint + typecheck in CI (GitHub Actions).
- **Config:** all network/timing values (poll interval, visibility timeout, IP allowlist, base URL) injectable; sandbox base `https://sandbox.api.yellowcard.io`.
- **Compatibility:** core has no framework imports; adapters are separate entry points so consumers pull only what they use.

## 7. Architecture

```text
core/
  signature/   verifyWebhookSignature(rawBody, header, secretLookup)
  auth/        YcHmacV1 signer(timestamp, path, method, body?)
  receive/     WebhookReceiver (fast-ack)         + EventQueue (interface)
  process/     Processor/Worker                   + IdempotencyStore (interface)
  reconcile/   Reconciler (TransactionsClient over FR-8)
  travelrule/  callback handler (VaultOwnerResolver interface)
  events/      payload types, custody status enum, v2 enum, legacy->v2 normalizer
  obs/         logger + redaction, metrics hooks
adapters/
  http/        express | nestjs | next
  store/       memory | postgres
examples/      runnable sandbox end-to-end
```

Extension seams (interfaces the integrator implements or picks): `EventQueue`, `IdempotencyStore`, `VaultOwnerResolver`, a secret-lookup function, and a logger/metrics sink. Any residual API detail is isolated behind these, so a change touches an adapter, not the core.

## 8. Public API sketch (indicative)

```ts
// Receiving
const receiver = new WebhookReceiver({
  secrets: (apiKeyId: string) => string,      // key id -> secret
  queue: EventQueue,
  allowlistIps?: string[],
});
await receiver.handle(rawBody, headers);        // verifies + enqueues + returns ack result

// Processing
const worker = new Processor({
  queue: EventQueue,
  idempotency: IdempotencyStore,
  fetchAuthoritative?: boolean,                 // FR-5
  transactions?: TransactionsClient,
  handler: (event: YcEvent, record?: YcTransaction) => Promise<void>,
});
worker.start();

// Reconciling
const reconciler = new Reconciler({
  transactions: TransactionsClient,             // uses YcHmacV1 signer (FR-8)
  idempotency: IdempotencyStore,
  queue: EventQueue,
  intervalMs, window, filters,
});
reconciler.start();

// Travel-rule callback
const callback = new TravelRuleCallback({
  secrets, resolver: (vaultId) => Promise<{ firstname; lastname; country } | null>,
});
await callback.handle(rawBody, headers);        // returns 200 body or non-2xx
```

## 9. Data model (Postgres reference store)

As built in M4 (`postgresSchema()`; Postgres 13+):

- `yc_webhook_queue(event_key PK, id, status, event, source, payload JSONB, received_at, seq, state ready|leased|dead, visible_at, lease_token UUID, attempts, dead_reason, dead_at)`. The primary key is the D6 event key (`eventKey(id, status)`, which lowercases status), equivalent to `(id, status)`. `visible_at` holds both "visible after" for ready rows and "lease expires" for leased rows. Leasing uses `FOR UPDATE SKIP LOCKED`; acked rows are deleted, and dead-lettered rows are kept.
- `yc_processed(event_key PK, id, status, sequence_id, source, processed_at)` is the dedupe ledger, indexed on `id` and `sequence_id`.
- No reconciliation cursor table. The reconciler rescans a fixed lookback window each run, which is idempotent.
- Atomic mode (D1): `PostgresIdempotencyStore.runExactlyOnce` inserts the key first inside a transaction (locking it against concurrent workers), runs the handler with that transaction as `context.tx`, then commits. The effect must be written through `context.tx`.

## 10. Security requirements

- Verify every inbound request (webhook and travel-rule) before trusting or logging its body. The only permitted pre-verification read is extracting the webhook `apiKey` to select a secret (FR-1).
- Constant-time signature comparison; never log raw signatures, secrets, or PII.
- Support static-IP allowlisting as defense-in-depth.
- HTTPS only; secrets sourced from env/secret-manager, never hardcoded (README guidance).
- Travel-rule: reject unknown vaults with no data; never substitute default/company identity.

## 11. Testing & acceptance

- **Unit (no account):** signature verify (valid/invalid/tampered/missing-or-unknown `apiKey`), `YcHmacV1` signer vs documented example, dedupe on `(id, status)` including a full CREATED→PROCESSING→COMPLETE sequence, legacy→v2 normalization, redaction, reconciler diff logic with fixtures (missing transaction; missed terminal status; fully reconciled), travel-rule contract (lowercase, ISO-2, unknown→non-2xx).
- **Contract:** a mock signer generating valid/invalid signatures; replay/duplicate scenarios; out-of-order delivery (terminal before non-terminal); crash-between-effect-and-mark simulation.
- **Offline end-to-end (CI, no account):** the Express example over real HTTP against a simulated Yellow Card API (`test/e2e`). The simulator verifies `YcHmacV1` on every call independently of the kit, signs webhooks and travel-rule callbacks, delivers each webhook once with no retry, and can drop any webhook. Covers:
  1. Deposit → webhook received, verified, deduped, processed; a later reconciliation finds no gap.
  2. Deliver the same event twice (byte-identical, original signature) → handler effect once.
  3. Drop the webhook → reconciler detects and recovers it.
  4. Custody send → `created`/`processing`/`complete` each processed once; drop only `complete` → reconciler recovers it.
  5. Signed travel-rule callback → correct 200 body within budget, send completes; unknown vault → non-2xx, send fails.
  6. Tampered body → 401, never processed; unfunded send → `created` then `failed`, nothing applied.
- **Sandbox end-to-end (needs sandbox keys + public https URL):** `examples/sandbox-e2e/run.ts`. The sandbox has no documented way to simulate an inbound custody deposit (A9), so the run drives a custody **send** instead: an INTERNAL send from an unfunded vault, which should emit `CUSTODY.CREATED` then `CUSTODY.FAILED` (a funded vault completes instead). It drops the terminal webhook on arrival and requires the reconciler to recover it; replays a captured webhook to prove dedupe; and records evidence for R1 (signature verifies over the raw bytes received) and R6 (webhook `id` equals the create response `id`). The travel-rule check is opt-in, because registering the callback replaces the account's endpoint. **Status:** written, not yet run; it is the remaining gate for R1 and R6 before publishing 1.0.
- **CI:** Vitest + lint + typecheck green on GitHub Actions.

## 12. Milestones

- **M1 — Pure core:** signature verify + `YcHmacV1` signer + types/enums + normalizer (fully unit-testable, no account).
- **M2 — Receive + process:** receiver + in-memory queue + idempotency store + worker (dedupe).
- **M3 — Reconcile:** TransactionsClient + reconciler against Get Transactions / Reconciliation Report.
- **M4 — Adapters & store:** Express + NestJS + Next.js; Postgres reference store.
- **M5 — Travel-rule template.**
- **M6 — Sandbox E2E + README (<10-min quickstart) + CI + publish.**

## 13. Success metrics / definition of done

- All FR acceptance criteria pass.
- Zero event loss and exactly-once processing demonstrated in sandbox, including the dropped-webhook recovery.
- Travel-rule template meets the exact contract within the 10-s budget.
- A new developer reaches a working Express receiver from the README in under 10 minutes.
- No secret/PII in logs by default; CI green.

## 14. Risks & open questions

- R1. **Inbound HMAC construction** — assumed HMAC-SHA256 over the raw body, base64. Confirm byte-for-byte by capturing one real sandbox webhook before publishing. (High confidence; one check.)
- R2. **Rate limits undocumented** — reconciler must default to conservative polling + backoff on 429.
- R8. **Travel-rule unknowns.** Retry behaviour after a failed or timed-out callback, and which sends trigger it, are undocumented (A8). The template assumes no retry and fails closed. Confirm in the sandbox (M6) along with the `/business/callback-config` path.
- R7. **Fiat reconciliation not covered** — `GET /business/transactions` lists custody only, so v1's reconciler recovers missed custody webhooks only. Fiat recovery needs the fiat list endpoints (A7) and a decision on which of the 29 fiat statuses are terminal. The reconciler reads through a source interface, so this is additive.
- R3. **Account access** — some flows need a sandbox key; keep the core provable without one (fixtures + mock signer).
- R4. **Overlap** — Yellow Card may have internal tooling; position as an integrator toolkit, not a replacement.
- R5. **Docs drift** — event-name migration (v2) and endpoints may change; isolate behind interfaces and pin doc versions in Appendix A.
- R6. **Event-key assumption** — D6 assumes a custody send's webhooks share the transaction `id` and differ by `status`. Confirm with the same sandbox capture as R1 (record all webhooks for one send). If Yellow Card instead issues a unique `id` per webhook, `(id, status)` remains correct (just redundant), so no rework is needed; only the docs note changes. The event key is computed in one function so any adjustment is a one-line change.

## 15. Out of scope / future

- Full outbound API SDK (collections, payouts, rates, conversions) — natural v2, building on the `YcHmacV1` signer.
- Additional durable stores (Redis, SQS, DynamoDB) — interfaces are ready; implementations later.
- Memo/tag and UTXO travel-rule resolution when Yellow Card adds support.

---

## 16. Build decisions (locked 2026-12-11)

These five were open; they are now decided so the build can proceed without rework.

- **D1 — Exactly-once contract.** Default: **at-least-once** invocation + dedupe on the event key `(id, status)` (D6) via `IdempotencyStore` (store-agnostic; the integrator's handler must be idempotent). An **opt-in atomic mode** — processed-mark commits in the same transaction as the handler's effect — is available only with the Postgres store. (FR-4)
- **D2 — Package layout.** A **single npm package** with multiple entry points (`/express`, `/nestjs`, `/next`, `/postgres`). Not a monorepo in v1.
- **D3 — Stores.** The `EventQueue`/`IdempotencyStore` interfaces and their **in-memory** implementations live in the core, which stays **zero runtime deps**. The **Postgres** implementation ships as a **separate entry point / example**, so pulling it in is the integrator's choice. (FR-3)
- **D4 — Handler input.** The handler always receives the **normalized event**; it additionally receives the **authoritative Get Transaction record** when `fetchAuthoritative` is enabled. (FR-5, §8)
- **D5 — Correlation key (amended v1.1).** Correlate to the integrator's own records on **`sequenceId`**, falling back to **`id`** when `sequenceId` is absent. This is for **correlation only**; `sequenceId` is integrator-supplied, not guaranteed unique per event, and is never used for dedupe or the reconciler gap check (those use the event key, D6).
- **D6 — Event key (added v1.1).** Queue entries, the idempotency ledger and the reconciler gap check all key on **`(id, status)`**. Rationale: a custody send emits several webhooks (CREATED→PROCESSING→COMPLETE|FAILED), each carrying the same transaction record; keying on `id` alone would process the first and discard the terminal one as a duplicate. `status` is used rather than `event` because event names change across the legacy→v2 migration while `status` values do not. Pending byte-level confirmation (R6).
- **D7 — Runtime (added v1.1, corrected during M1).** Node **22.12+**. Node 18 (EOL April 2025) and Node 20 (EOL April 2026) are unsupported; current Vitest and tsup also require Node 22+.
- **Trivial defaults:** npm name `yellowcard-webhook-kit` (a scoped `@owner/...` name is an acceptable substitute); MIT; README carries the unofficial disclaimer.

### Owner-confirmed prerequisite (not a design decision)

- **Yellow Card sandbox access.** Whether sandbox credentials can be obtained (via partner onboarding) is the builder's to confirm. It gates the live end-to-end proof and the three account-dependent verifications: the inbound-HMAC byte-check (R1), the provided static webhook IP(s), and real rate-limit behaviour (R2). If access is unavailable, the kit still ships with fixture + mock-signer unit proof; only the demo's framing shifts from "live sandbox run" to "documented + unit-proven."

## Appendix A — Verified Yellow Card facts (source of truth)

Sources (append `.md` to any page for markdown; index at `/llms.txt`): `/docs/webhooks-api`, `/docs/the-travel-rule-webhook`, `/docs/authentication-api`, `/docs/integration-security-guide`, `/docs/sandbox-testing-api`, `/reference/list-transactions`, `/reference/get-custody-send`, `/reference/get-consolidated-recon`, `/reference/create-callback-config`.

**A1. Inbound webhook signature.** Header `X-YC-Signature` = base64 HMAC-SHA256 over the raw request body, keyed by the secret of the API key the original request used. The `apiKey` id is in the payload → use it to pick the secret. No timestamp header on inbound webhooks; defense is signature + static-IP allowlist + dedupe on `id`.

**A2. Outbound REST auth — `YcHmacV1`.** `X-YC-Timestamp` (ISO-8601, within ±5 min of server) + `Authorization: YcHmacV1 <apiKeyId>:<signature>`. `signature = base64 HMAC-SHA256` over `timestamp + path + method` (+ `base64(sha256(rawBody))` for POST/PUT). Path includes `/business`; exclude query string; base64, not base64url. No delimiters between parts. The docs give no worked example with real key/secret/expected signature, only an illustrative message string (`2022-01-11T15:48:37.424Z/paymentPOST…`, without the `/business` prefix). They also do not say how a POST/PUT with no body is signed.

**A3. Delivery semantics.** Webhooks are delivered **once, with no retry and no dead-letter path**. Guidance: treat as a trigger and reconcile against Get Transactions.

**A4. Event model.** Fiat payload: `{ id, sequenceId, status, apiKey, event, errorCode?, sessionId, executedAt }`. Custody payload: full custody transaction record + `event` (`id, sequenceId, partnerId, endUserId, amount, networkFee, token, currency, network, type (send|receive), destinationType, status, event, externalId, transactionHash, sourceVaultId/Address, destinationVaultId/Address/Tag, countryCode, travelRuleData, apiKey, createdAt, updatedAt, error?`). **Dedupe key = `id`; `sequenceId` = integrator's own reference (correlation, not ordering).** _(Kit note: because one transaction emits several status webhooks, the kit dedupes on `(id, status)`; see D6.)_ `status` lowercase (`created|processing|complete|failed`), `event` uppercase (`CUSTODY.COMPLETE`). Custody lifecycle: sends → CREATED→PROCESSING→COMPLETE|FAILED (failed balance check skips PROCESSING); receives → single COMPLETE.

**A5. Event names.** v2 (current): `SEND.*`, `RECEIVE.*`, `CRYPTO_SEND.*`, `CRYPTO_RECEIVE.*`, `CONVERT.*`, `CUSTODY.*`. Legacy (deprecated): `PAYMENT.*`, `COLLECTION.*`, `SETTLEMENT.*`. States prefixed `RECEIVE.`/`SEND.`/`CUSTODY.`.

**A6. Documented processing flow.** Verify `X-YC-Signature` → read `id` + `status` → call Get Transaction (by id or sequenceId) for authoritative detail → reconcile against your record via `sequenceId` → return 2xx quickly and work asynchronously.

**A7. Reconciliation endpoints** (re-verified 11 Dec 2026 during M3).

- `GET /business/transactions` lists **custody transactions only** (crypto sends and receives, `type: send|receive`, status `created|processing|complete|failed`). Query: `vaultId`, `startDate`/`endDate` (ISO date; which timestamp they filter on is undocumented), `token`, `status` (no enum given), `sourceVaultId`, `destinationVaultId`, `sourceAddress`, `destinationAddress`, `txHash`, `pageSize` (1–100, default 15), `cursor`. Response `{ transactions, pagination: { pageSize, nextCursor, total } }`; `nextCursor` null/absent on the last page.
- `GET /business/sends/{id}`: one custody send or receive, by id or sequenceId.
- `GET /business/recon`: required `startDate`/`endDate` (`YYYY-MM-DD`), `pageSize`, `cursor`. Response `{ dateRange, openingBalance, closingBalance, transactions, pagination }`.
- Fiat: `GET /business/send/{id}`, `/business/send/sequence-id/{id}`, `/business/receive/{id}`, `/business/receive/sequence-id/{id}`. Fiat records use a separate 29-value status enum. Fiat list endpoints (`GET /business/sends`, `GET /business/receives`) exist but were not verified.
- No 429 or `Retry-After` behaviour is documented.

**A8. Travel-rule callback.** Inbound `POST`, 10-s timeout, failure stops the send. Headers `X-YC-Signature` (over raw body) + `X-YC-API-Key` (key id) + `Content-Type: application/json`. Body `{ vaultId }`. Response 200 `{ firstname, lastname, country }` — lowercase, ISO-3166-1 alpha-2; non-2xx with no data if unknown. Registered via `POST /callback-config` (upsert, single endpoint). Re-verified 11 Dec 2026 during M5: the OpenAPI reference gives the path as `POST /business/callback-config` with body `{ endpoint, apiKey }` and response `{ partnerId, endpoint, createdAt, updatedAt }`, so the client uses `/business/callback-config`. The docs don't say whether Yellow Card retries a failed callback, which flows or thresholds trigger it, or how to remove a registration.

**A9. Sandbox.** Base `https://sandbox.api.yellowcard.io`. Test fiat accounts: success `1111111111`, failure `0000000000` (momo `+{cc}1111111111` / `+{cc}0000000000`). Sandbox crypto simulation addresses (success/failure per network) apply to direct-settlement payments, not custody. Simulate Deposit (`POST /business/virtual-accounts/simulate-deposit`: `accountNumber`, `amount`, optional `sequenceId`; sandbox/staging only) credits a **virtual bank account**, i.e. a fiat deposit. There is no documented way to simulate an inbound custody deposit, so the sandbox E2E (§11) drives custody sends instead. Webhook subscriptions: `POST /business/webhooks/` (`url`, `state`, `active`), `GET /business/webhooks/` (`{ webhooks: [...] }`), `DELETE /business/webhooks/{id}` (204); an account can hold several.

**A10. Amounts/currencies.** USD is the API base currency; local amounts in `convertedAmount`/`*Local`; `rate` = local units per 1 USD. Fiat incl. NGN, KES, GHS, ZAR, UGX, TZS, ZMW, MXN, ARS, BRL, COP; custody stablecoins USDT, USDC, PYUSD, EURC.

**A11. Rate limits.** Not publicly documented as of the verification date — assume none advertised and design conservative polling + 429 backoff.
