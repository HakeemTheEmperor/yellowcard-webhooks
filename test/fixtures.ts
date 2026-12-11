/**
 * Payloads modelled on the examples in Yellow Card's webhooks docs
 * (verified 2026-12-11). Secrets are test-only values.
 */
export const TEST_API_KEY_ID = "513fc4c3aaeb2a8f292a740ea178d830";
export const TEST_SECRET = "test-secret-do-not-use";

export const fiatPayload = {
  id: "00e97bc4-1429-4ce7-acb5-841f9d9ed059",
  sequenceId: "1a051f68-5c55-44c8-b4a0-366800daaf19",
  status: "failed",
  apiKey: TEST_API_KEY_ID,
  event: "RECEIVE.FAILED",
  errorCode: "REFUSED",
  sessionId: "a4cf97cd-8f1a-4e38-842b-e9597affb199",
  executedAt: "2023-02-20T14:25:30.459Z",
};

/** The fiat example serialized with JSON.stringify, as the raw body. */
export const fiatRawBody = JSON.stringify(fiatPayload);

/** base64(HMAC-SHA256(TEST_SECRET, fiatRawBody)), computed independently with node:crypto. */
export const fiatSignature = "1Lkn2KrWhN2QWiBIB3OfpLfUyAXJaqAWzXBldbwm4wQ=";

export const custodyPayload = {
  id: "b3f1c0e2-7d4a-4f1b-9a2e-5c8d1f0e7a44",
  sequenceId: "partner-ref-001",
  partnerId: "partner-123",
  endUserId: "end-user-456",
  amount: 250,
  networkFee: 1.1,
  token: "USDT_TRC20",
  currency: "USDT",
  network: "TRC20",
  type: "send",
  destinationType: "EXTERNAL",
  status: "complete",
  event: "CUSTODY.COMPLETE",
  externalId: "ext-789",
  transactionHash: "a".repeat(64),
  sourceVaultId: "vault-src",
  sourceAddress: "TSourceAddress",
  destinationAddress: "TDestinationAddress",
  countryCode: "NG",
  travelRuleData: { beneficiaryName: "Jane Doe", beneficiaryCountry: "NG" },
  apiKey: TEST_API_KEY_ID,
  createdAt: "2026-09-09T09:15:02.311Z",
  updatedAt: "2026-09-09T09:17:44.902Z",
};
