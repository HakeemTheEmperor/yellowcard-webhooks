# yellowcard-webhook-kit

A reliability toolkit for receiving and reconciling Yellow Card webhooks in TypeScript.

> **Unofficial.** This is a community project. It is not affiliated with, endorsed by or supported by Yellow Card.

**Status:** pre-release (milestone M2 of [the PRD](docs/prd.md)). Done so far: signature verification, the `YcHmacV1` request signer, event types, the fast-ack receiver, and the exactly-once worker with in-memory stores. Still to come: the reconciler, framework adapters, the Postgres store and the travel-rule callback. A full quickstart arrives with M6.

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
npm run check   # typecheck + lint + tests
npm run build
```

## License

MIT
