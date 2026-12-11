# yellowcard-webhook-kit

A reliability toolkit for receiving and reconciling Yellow Card webhooks in TypeScript.

> **Unofficial.** This is a community project. It is not affiliated with, endorsed by or supported by Yellow Card.

Yellow Card delivers each webhook once and never retries. This kit makes sure you still process every event exactly once: it verifies signatures on the raw body, stores before acknowledging, deduplicates, retries your handler, and reconciles against the API to recover webhooks that never arrived.

**Status:** pre-release, v0.1.0. Every feature is built and tested offline against a simulated Yellow Card API (`test/e2e`). The live sandbox run (`npm run sandbox:e2e`) has not been run yet.

Requires Node 22.12+. No runtime dependencies. Uses WebCrypto, so the core also runs on edge runtimes.

## Verification status

This kit is built entirely from Yellow Card's public docs. Its behavior falls into two tiers: proven offline by the test suite, and assumed from the docs pending a run against the live sandbox. Everything in the second tier is isolated so that confirming it — or correcting it — is a small, localized change.

**Proven offline.** The end-to-end suite ([test/e2e](test/e2e)) runs the real adapters over HTTP against a simulator that signs its own traffic and verifies the kit's signatures independently. It covers signature verification (cross-checked against a second HMAC implementation, `node:crypto`, in [test/signer.test.ts](test/signer.test.ts)), exactly-once processing under duplicate redelivery and worker crashes, reconciliation recovering a deliberately dropped webhook, out-of-order status handling, and the travel-rule callback both answering and failing closed. These guarantees hold regardless of the sandbox.

**Assumed from the docs, pending a live sandbox run.** Each item is the documented contract as I read it, with the live check that will confirm it and what protects you if it turns out different:

- **Webhook signature input** — `base64(HMAC-SHA256(secret, raw request body bytes))`, i.e. the exact bytes as received, before any parse or re-serialize. This is the single most important assumption. It lives entirely in [src/core/signature/verify.ts](src/core/signature/verify.ts); if the live bytes differ, that one file changes and nothing else does.
- **Status-string alignment** — a webhook's `status` and the Transactions API's `status` use the same token for a given terminal state, so the event key `(id, status)` matches across a live webhook and a reconciler recovery. Matching is case- and whitespace-insensitive. If the two ever diverge, your handler still runs correctly (it must be idempotent); only the reconciler's "no gap" accounting would be affected, never your data.
- **Travel-rule callback** — carries the API key id in the `X-YC-API-Key` header (the body is only `{ vaultId }`) and is signed over the raw body like a webhook. Isolated to [src/core/travelrule/callback.ts](src/core/travelrule/callback.ts).
- **Event-name tables** — the legacy↔v2 family mapping and the fiat/custody state tables follow the docs as of 2026-12-11. Unknown or renamed names normalize to `{ kind: "unknown" }` rather than throwing, so a new event type is handled safely rather than crashing a receiver.
- **Reconcile pagination and rate limits** — undocumented, so defaults are conservative (15-minute interval, a cursor-loop guard, a page cap). Tune them once real limits are known.

**Confirming it.** With sandbox keys, `npm run sandbox:e2e` exercises the first three items end to end against Yellow Card itself. Until then, the assumptions above are exactly what the offline suite checks — and if you hit a discrepancy against the real API, please open an issue; corrections to this list are welcome.

## Quickstart (about 10 minutes)

You need Node 22.12+ and a Yellow Card **sandbox** API key id and secret.

### 1. Install and configure (2 min)

```sh
git clone https://github.com/HakeemTheEmperor/yellowcard-webhooks.git
cd yellowcard-webhooks
npm install
cp examples/express/.env.example examples/express/.env   # then set YC_API_KEY_ID and YC_SECRET
```

### 2. Run the example server (1 min)

```sh
npm run example
```

It listens on `http://localhost:3000` with a webhook receiver at `/yellowcard/webhooks` and a travel-rule callback at `/yellowcard/travel-rule`. It also runs a worker and the reconciler. The code is in [examples/express/src/app.ts](examples/express/src/app.ts), about 150 lines, and is a good template for your own service.

### 3. Send it a signed test webhook (1 min)

In a second terminal:

```sh
npm run example:send-test-webhook            # → 200, and the server logs "Handled event."
npm run example:send-test-webhook -- --tamper  # → 401, signature rejected
```

### 4. Receive real sandbox webhooks (5 min)

Yellow Card can only deliver to a public https URL. Expose the server with a tunnel and subscribe that URL:

```sh
ngrok http 3000                                                  # or any https tunnel
npm run example:register-webhook -- https://<your-tunnel-host>   # subscribes .../yellowcard/webhooks
```

Any sandbox activity on your account now shows up in the server log. Remove the subscription when you're done: `npm run example:register-webhook -- --list`, then `-- --delete <id>`.

### 5. Use it in your app

```sh
npm install yellowcard-webhook-kit
```

Copy the wiring from `examples/express/src/app.ts`, replace the in-memory stores with the [Postgres store](#postgres-store), and put your business logic in the handler. The sections below explain each piece.

## Receive and process webhooks

The receiver verifies each webhook, stores it and returns 200 right away. A worker then runs your handler once per event key `(id, status)`.

```ts
import {
  MemoryEventQueue,
  MemoryIdempotencyStore,
  Processor,
  WebhookReceiver,
} from "yellowcard-webhook-kit";

const queue = new MemoryEventQueue(); // dev only: swap for a durable store in production
const processor = new Processor({
  queue,
  idempotency: new MemoryIdempotencyStore(),
  handler: async (event, { attempt, source }) => {
    // Must be idempotent. Throw to retry with backoff.
    if (event.kind === "custody" && event.payload.status === "complete") {
      /* credit the user */
    }
  },
});
const receiver = new WebhookReceiver({
  secrets: { [process.env.YC_API_KEY_ID!]: process.env.YC_SECRET! },
  queue,
  onEnqueued: () => processor.notify(),
});
processor.start();

// In your HTTP route, with the raw body:
const result = await receiver.handle({ rawBody, headers, remoteAddress });
res.status(result.status).end();
```

Events for the same transaction can arrive out of order. Treat status as monotonic: ignore `processing` once you've applied `complete` or `failed`.

## Recover missed webhooks

Yellow Card sends each webhook once, with no retry. The reconciler regularly lists recent custody transactions. Any transaction in a final status (`complete` or `failed`) that you haven't processed is fed through the same worker, so a recovered event still runs your handler exactly once.

```ts
import { Reconciler, YellowCardClient } from "yellowcard-webhook-kit";

const client = new YellowCardClient({
  apiKeyId: process.env.YC_API_KEY_ID!,
  secret: process.env.YC_SECRET!,
  // baseUrl defaults to the sandbox; use PRODUCTION_BASE_URL in production
});
const reconciler = new Reconciler({
  transactions: client,
  idempotency, // the same stores the Processor uses
  queue,
  onEnqueued: () => processor.notify(),
});
reconciler.start(); // every 15 min, scanning the last 3 days
```

Pass `fetchAuthoritative: true, transactions: client` to the `Processor` to give your handler the latest Get Transaction record as `context.record`.

The reconciler covers custody transactions only, because Yellow Card's Get Transactions endpoint doesn't list fiat sends and receives.

## Framework adapters

Each adapter is a separate entry point, so you only load the one you use. Each gives the receiver the **raw** request body, which signature verification needs.

```ts
// Express: yellowcard-webhook-kit/express
import { yellowCardWebhook } from "yellowcard-webhook-kit/express";
app.post(
  "/yellowcard/webhooks",
  express.raw({ type: "*/*" }),
  yellowCardWebhook(receiver),
);
```

```ts
// NestJS: yellowcard-webhook-kit/nestjs (create the app with { rawBody: true })
import { YellowCardWebhookModule } from "yellowcard-webhook-kit/nestjs";
@Module({
  imports: [
    YellowCardWebhookModule.forRoot({ receiver, processor, reconciler }),
  ],
})
export class AppModule {}
const app = await NestFactory.create(AppModule, { rawBody: true });
```

```ts
// Next.js App Router: yellowcard-webhook-kit/next (app/api/yellowcard/webhooks/route.ts)
import { yellowCardWebhookRoute } from "yellowcard-webhook-kit/next";
export const POST = yellowCardWebhookRoute(receiver);
```

On serverless platforms there's no long-running worker. Use a durable store, and run the reconciler and worker from a scheduled route with `yellowCardCronRoute({ processor, reconciler, authorize })`.

For the IP allowlist behind a proxy, pass `getRemoteAddress`. Return an address your proxy sets, never a header the client controls.

## Postgres store

The in-memory stores are for development only. In production, use the Postgres store. It works with any `pg`-compatible pool; the kit has no database driver of its own.

```ts
import pg from "pg";
import {
  PostgresEventQueue,
  PostgresIdempotencyStore,
  migratePostgres,
} from "yellowcard-webhook-kit/postgres";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await migratePostgres(pool); // or apply postgresSchema() in your migration tool
const queue = new PostgresEventQueue(pool);
const idempotency = new PostgresIdempotencyStore(pool);
```

**Atomic mode.** If your business data lives in the same database, set `atomic: true` on the `Processor` and write your effect through `context.tx`. The effect and the processed mark then commit together, so the effect is applied exactly once even if a worker crashes mid-handler.

```ts
const processor = new Processor({
  queue,
  idempotency,
  atomic: true,
  handler: async (event, { tx }) => {
    await tx!.query(
      "UPDATE balances SET amount = amount + $1 WHERE user_id = $2",
      [
        /* ... */
      ],
    );
  },
});
```

## Travel-rule callback

During a custody send, Yellow Card calls your callback endpoint with `{ vaultId }` and expects the vault owner within **10 seconds**. A slow, wrong or failed answer fails the send. `TravelRuleCallback` handles the protocol: it checks the signature using the key id in `X-YC-API-Key`, enforces a time budget and validates the answer. You supply the lookup.

```ts
import { TravelRuleCallback } from "yellowcard-webhook-kit";
import { yellowCardTravelRule } from "yellowcard-webhook-kit/express";

const callback = new TravelRuleCallback({
  secrets: { [process.env.YC_API_KEY_ID!]: process.env.YC_SECRET! },
  // Indexed lookup. Return null for an unknown vault; never a default identity.
  resolver: async (vaultId, { signal }) => {
    const owner = await db.vaultOwners.findByVaultId(vaultId, { signal });
    return (
      owner && {
        firstname: owner.firstName,
        lastname: owner.lastName,
        country: owner.countryCode,
      }
    );
  },
});
app.post(
  "/yellowcard/travel-rule",
  express.raw({ type: "*/*" }),
  yellowCardTravelRule(callback),
);

// Register the endpoint once (an upsert: Yellow Card keeps one per account):
await client.upsertCallbackConfig({
  endpoint: "https://api.example.com/yellowcard/travel-rule",
});
```

- **Known vault:** 200 with exactly `{ firstname, lastname, country }`. Keys are lowercase and `country` is normalized to ISO 3166-1 alpha-2. Any extra fields on your record are dropped.
- **Unknown vault:** 404. **Bad signature:** 401. **Slow resolver:** 504 after `timeoutMs` (default 5 s). **Invalid answer** (e.g. `KEN` instead of `KE`, or a blank name): 500. None of these send a body.
- **Other frameworks:** use `travelRule` in the NestJS module (served at `yellowcard/travel-rule`) or `yellowCardTravelRuleRoute(callback)` in Next.js. Avoid serverless cold starts on this route.

## Verify a webhook directly

Pass the **raw** request body. A parsed and re-serialized object will not verify.

```ts
import {
  parseWebhookPayload,
  verifyWebhookSignature,
} from "yellowcard-webhook-kit";

const verified = await verifyWebhookSignature({
  rawBody, // exact bytes received
  signature: headers["x-yc-signature"],
  secrets: { [process.env.YC_API_KEY_ID!]: process.env.YC_SECRET! },
});
if (!verified.ok) return respond(401); // verified.error.code says why

const event = parseWebhookPayload(verified.value.payload);
```

## Sign an outbound request

```ts
import { signRequest } from "yellowcard-webhook-kit";

const headers = await signRequest({
  apiKeyId: process.env.YC_API_KEY_ID!,
  secret: process.env.YC_SECRET!,
  method: "GET",
  path: "/business/transactions", // include /business; any query string is not signed
});
await fetch(
  "https://sandbox.api.yellowcard.io/business/transactions?limit=50",
  { headers },
);
```

Keep secrets in environment variables or a secret manager. Never hardcode them.

## Testing

```sh
npm install
npm run check      # typecheck + lint + all tests (Postgres via PGlite)
npm run test:e2e   # only the end-to-end suite
```

**End-to-end suite** ([test/e2e](test/e2e)). Runs the Express example over real HTTP against a simulated Yellow Card API. The simulator checks the `YcHmacV1` signature on every API call independently of the kit. It signs its webhooks and travel-rule callbacks, delivers each webhook once, and can drop any webhook on purpose. The suite covers these scenarios: a deposit, duplicate redelivery, a tampered webhook, a dropped webhook recovered by the reconciler, a send's full status sequence, an unfunded send failing, and the travel-rule callback (both answered and failing closed). It also checks that the effect is applied at most once.

**Real Postgres.** These integration tests are skipped unless `YC_TEST_DATABASE_URL` is set:

```sh
docker run --rm -p 5432:5432 -e POSTGRES_PASSWORD=test postgres:17
YC_TEST_DATABASE_URL=postgres://postgres:test@localhost:5432/postgres npm test
```

**Live sandbox run** ([examples/sandbox-e2e/run.ts](examples/sandbox-e2e/run.ts)). Runs the same checks against Yellow Card's sandbox, using sandbox keys and an https tunnel to port 3100:

```sh
cp examples/sandbox-e2e/.env.example examples/sandbox-e2e/.env   # keys + PUBLIC_URL
npm run sandbox:e2e
```

It creates a temporary webhook subscription, two vaults and an unfunded internal send, and drops the send's final webhook so the reconciler has to recover it. It also replays a webhook to check deduplication. Results go to `examples/sandbox-e2e/reports/`, which is git-ignored. The run deletes only the subscription it created. Add `-- --register-travel-rule` to also test the callback, but note that this **replaces** your account's travel-rule endpoint.

## Releasing

1. Update `version` in `package.json` and move the `CHANGELOG.md` entries under the new version.
2. Run `npm run check && npm run check:package` (build, [publint](https://publint.dev), [are-the-types-wrong](https://arethetypeswrong.github.io)).
3. Tag and push: `git tag v0.1.0 && git push origin v0.1.0`. The release workflow publishes to npm with provenance. It needs the `NPM_TOKEN` repository secret.

## License

MIT
