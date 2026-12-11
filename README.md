# yellowcard-webhook-kit

A reliability toolkit for receiving and reconciling Yellow Card webhooks in TypeScript.

> **Unofficial.** This is a community project. It is not affiliated with, endorsed by or supported by Yellow Card.

**Status:** pre-release (milestone M1 of [the PRD](docs/prd.md)). The pure core is done: signature verification, the `YcHmacV1` request signer, event types and the legacy→v2 normalizer. The receiver, worker, reconciler, adapters and travel-rule callback come next. A full quickstart arrives with M6.

Requires Node 22.12+. No runtime dependencies. Uses WebCrypto, so the core also runs on edge runtimes.

## Verify a webhook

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
