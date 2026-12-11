# yellowcard-webhook-kit

A reliability toolkit for receiving and reconciling Yellow Card webhooks in TypeScript.

> **Unofficial.** This is a community project. It is not affiliated with, endorsed by or supported by Yellow Card.

**Status:** pre-release (milestone M5 of [the PRD](docs/prd.md)). Every piece of the kit is built: signature verification, the `YcHmacV1` request signer, event types, the fast-ack receiver, the exactly-once worker, the API client and reconciler, Express/NestJS/Next.js adapters, the Postgres store, and the travel-rule callback. Still to come: the sandbox end-to-end run and a full quickstart (M6).

Requires Node 22.12+. No runtime dependencies. Uses WebCrypto, so the core also runs on edge runtimes.

## Receive and process webhooks

The receiver verifies each webhook, stores it and returns 200 right away. A worker then runs your handler once per event key `(id, status)`.

```ts
import { MemoryEventQueue, MemoryIdempotencyStore, Processor, WebhookReceiver } from "yellowcard-webhook-kit";

const queue = new MemoryEventQueue();             // dev only: swap for a durable store in production
const processor = new Processor({
  queue,
  idempotency: new MemoryIdempotencyStore(),
  handler: async (event, { attempt, source }) => {
    // Must be idempotent. Throw to retry with backoff.
    if (event.kind === "custody" && event.payload.status === "complete") { /* credit the user */ }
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
  idempotency,                                   // the same stores the Processor uses
  queue,
  onEnqueued: () => processor.notify(),
});
reconciler.start();                              // every 15 min, scanning the last 3 days
```

Pass `fetchAuthoritative: true, transactions: client` to the `Processor` to give your handler the latest Get Transaction record as `context.record`.

The reconciler covers custody transactions only, because Yellow Card's Get Transactions endpoint doesn't list fiat sends and receives.

## Framework adapters

Each adapter is a separate entry point, so you only load the one you use. Each gives the receiver the **raw** request body, which signature verification needs.

```ts
// Express: yellowcard-webhook-kit/express
import { yellowCardWebhook } from "yellowcard-webhook-kit/express";
app.post("/yellowcard/webhooks", express.raw({ type: "*/*" }), yellowCardWebhook(receiver));
```

```ts
// NestJS: yellowcard-webhook-kit/nestjs (create the app with { rawBody: true })
import { YellowCardWebhookModule } from "yellowcard-webhook-kit/nestjs";
@Module({ imports: [YellowCardWebhookModule.forRoot({ receiver, processor, reconciler })] })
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
import { PostgresEventQueue, PostgresIdempotencyStore, migratePostgres } from "yellowcard-webhook-kit/postgres";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await migratePostgres(pool);                     // or apply postgresSchema() in your migration tool
const queue = new PostgresEventQueue(pool);
const idempotency = new PostgresIdempotencyStore(pool);
```

**Atomic mode.** If your business data lives in the same database, set `atomic: true` on the `Processor` and write your effect through `context.tx`. The effect and the processed mark then commit together, so the effect is applied exactly once even if a worker crashes mid-handler.

```ts
const processor = new Processor({
  queue, idempotency, atomic: true,
  handler: async (event, { tx }) => {
    await tx!.query("UPDATE balances SET amount = amount + $1 WHERE user_id = $2", [/* ... */]);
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
    return owner && { firstname: owner.firstName, lastname: owner.lastName, country: owner.countryCode };
  },
});
app.post("/yellowcard/travel-rule", express.raw({ type: "*/*" }), yellowCardTravelRule(callback));

// Register the endpoint once (an upsert: Yellow Card keeps one per account):
await client.upsertCallbackConfig({ endpoint: "https://api.example.com/yellowcard/travel-rule" });
```

- **Known vault:** 200 with exactly `{ firstname, lastname, country }`. Keys are lowercase and `country` is normalized to ISO 3166-1 alpha-2. Any extra fields on your record are dropped.
- **Unknown vault:** 404. **Bad signature:** 401. **Slow resolver:** 504 after `timeoutMs` (default 5 s). **Invalid answer** (e.g. `KEN` instead of `KE`, or a blank name): 500. None of these send a body.
- **Other frameworks:** use `travelRule` in the NestJS module (served at `yellowcard/travel-rule`) or `yellowCardTravelRuleRoute(callback)` in Next.js. Avoid serverless cold starts on this route.

## Verify a webhook directly

Pass the **raw** request body. A parsed and re-serialized object will not verify.

```ts
import { parseWebhookPayload, verifyWebhookSignature } from "yellowcard-webhook-kit";

const verified = await verifyWebhookSignature({
  rawBody,                                  // exact bytes received
  signature: headers["x-yc-signature"],
  secrets: { [process.env.YC_API_KEY_ID!]: process.env.YC_SECRET! },
});
if (!verified.ok) return respond(401);      // verified.error.code says why

const event = parseWebhookPayload(verified.value.payload);
```

## Sign an outbound request

```ts
import { signRequest } from "yellowcard-webhook-kit";

const headers = await signRequest({
  apiKeyId: process.env.YC_API_KEY_ID!,
  secret: process.env.YC_SECRET!,
  method: "GET",
  path: "/business/transactions",           // include /business; any query string is not signed
});
await fetch("https://sandbox.api.yellowcard.io/business/transactions?limit=50", { headers });
```

Keep secrets in environment variables or a secret manager. Never hardcode them.

## Development

```sh
npm install
npm run check   # typecheck + lint + tests (Postgres via PGlite)

# Also run the integration tests against a real Postgres server:
docker run --rm -p 5432:5432 -e POSTGRES_PASSWORD=test postgres:17
YC_TEST_DATABASE_URL=postgres://postgres:test@localhost:5432/postgres npm test
npm run build
```

## License

MIT
