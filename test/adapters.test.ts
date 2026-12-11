import "reflect-metadata";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Test } from "@nestjs/testing";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { yellowCardTravelRule, yellowCardWebhook } from "../src/express.js";
import { MemoryEventQueue, type TravelRuleCallback, WebhookReceiver } from "../src/index.js";
import { YELLOWCARD_MODULE_OPTIONS, YellowCardWebhookModule, type YellowCardModuleOptions } from "../src/nestjs.js";
import { yellowCardCronRoute, yellowCardTravelRuleRoute, yellowCardWebhookRoute } from "../src/next.js";
import { type AdapterHarness, receiverContract } from "./contract/receiver-contract.js";
import { type CallbackHarness, travelRuleContract } from "./contract/travel-rule-contract.js";
import { TEST_SECRET, fiatPayload } from "./fixtures.js";
import { secrets } from "./helpers.js";

const LOOPBACK = "127.0.0.1";

/** Sends requests to a listening Node HTTP server. */
function httpHarness(server: { address(): AddressInfo | string | null }, close: () => Promise<void>, path: string): AdapterHarness {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server is not listening on TCP");
  const url = `http://${LOOPBACK}:${String(address.port)}${path}`;
  return {
    send: async ({ body, headers }) => (await fetch(url, { method: "POST", body, headers })).status,
    close,
  };
}

function listen(app: express.Express): Promise<import("node:http").Server> {
  return new Promise((resolve) => {
    const server = app.listen(0, LOOPBACK, () => {
      resolve(server);
    });
  });
}

function closeServer(server: import("node:http").Server): Promise<void> {
  return new Promise((resolve) => server.close(() => { resolve(); }));
}

function signed(body: string) {
  return { "content-type": "application/json", "x-yc-signature": createHmac("sha256", TEST_SECRET).update(body).digest("base64") };
}

/** Sends travel-rule callbacks to a listening Node HTTP server. */
function callbackHarness(server: { address(): AddressInfo | string | null }, close: () => Promise<void>, path: string): CallbackHarness {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server is not listening on TCP");
  const url = `http://${LOOPBACK}:${String(address.port)}${path}`;
  return {
    send: async ({ body, headers }) => {
      const response = await fetch(url, { method: "POST", body, headers });
      return { status: response.status, contentType: response.headers.get("content-type"), text: await response.text() };
    },
    close,
  };
}

const noReceiver = new WebhookReceiver({ secrets, queue: new MemoryEventQueue() });

// ---------------------------------------------------------------- Express

receiverContract("Express", {
  peerAddress: LOOPBACK,
  async mount(receiver) {
    const app = express();
    app.post("/yc", express.raw({ type: "*/*" }), yellowCardWebhook(receiver));
    const server = await listen(app);
    return httpHarness(server, () => closeServer(server), "/yc");
  },
});

travelRuleContract("Express", {
  async mount(callback: TravelRuleCallback) {
    const app = express();
    app.post("/tr", express.raw({ type: "*/*" }), yellowCardTravelRule(callback));
    const server = await listen(app);
    return callbackHarness(server, () => closeServer(server), "/tr");
  },
});

describe("Express adapter", () => {
  it("fails loudly if the body was already parsed as JSON", async () => {
    const app = express();
    const errors: unknown[] = [];
    app.use(express.json());
    app.post("/yc", yellowCardWebhook(new WebhookReceiver({ secrets, queue: new MemoryEventQueue() })));
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      errors.push(error);
      res.status(500).end();
    });
    const server = await listen(app);
    const body = JSON.stringify(fiatPayload);
    const status = (await fetch(`http://${LOOPBACK}:${String((server.address() as AddressInfo).port)}/yc`, { method: "POST", body, headers: signed(body) })).status;
    await closeServer(server);
    expect(status).toBe(500);
    expect(String(errors[0])).toMatch(/raw request body.*express\.raw/);
  });

  it("accepts a raw body captured by an express.json verify hook", async () => {
    const app = express();
    const queue = new MemoryEventQueue();
    app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    app.post("/yc", yellowCardWebhook(new WebhookReceiver({ secrets, queue })));
    const server = await listen(app);
    const body = JSON.stringify(fiatPayload);
    const status = (await fetch(`http://${LOOPBACK}:${String((server.address() as AddressInfo).port)}/yc`, { method: "POST", body, headers: signed(body) })).status;
    await closeServer(server);
    expect(status).toBe(200);
    expect(queue.size).toBe(1);
  });

  it("uses getRemoteAddress when given", async () => {
    const handle = vi.fn(() => Promise.resolve({ outcome: "accepted", status: 200, key: "k" } as const));
    const handler = yellowCardWebhook({ handle }, { getRemoteAddress: () => "203.0.113.7" });
    const end = vi.fn();
    handler({ body: Buffer.from("{}"), headers: {} }, { status: () => ({ end }) }, vi.fn());
    await vi.waitFor(() => { expect(end).toHaveBeenCalled(); });
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ remoteAddress: "203.0.113.7" }));
  });
});

// ---------------------------------------------------------------- NestJS

async function nestApp(options: Parameters<typeof YellowCardWebhookModule.forRoot>[0], appOptions: { rawBody?: boolean } = { rawBody: true }) {
  const moduleRef = await Test.createTestingModule({ imports: [YellowCardWebhookModule.forRoot(options)] }).compile();
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Nest types its options as a class
  const app = moduleRef.createNestApplication({ ...appOptions, logger: false });
  await app.listen(0, LOOPBACK);
  return app;
}

receiverContract("NestJS", {
  peerAddress: LOOPBACK,
  async mount(receiver) {
    const app = await nestApp({ receiver });
    return httpHarness(app.getHttpServer() as import("node:http").Server, () => app.close(), "/yellowcard/webhooks");
  },
});

travelRuleContract("NestJS", {
  async mount(callback: TravelRuleCallback) {
    const app = await nestApp({ receiver: noReceiver, travelRule: callback });
    return callbackHarness(app.getHttpServer() as import("node:http").Server, () => app.close(), "/yellowcard/travel-rule");
  },
});

describe("NestJS adapter", () => {
  it("registers the travel-rule route only when a callback is configured", async () => {
    const app = await nestApp({ receiver: noReceiver });
    const harness = callbackHarness(app.getHttpServer() as import("node:http").Server, () => app.close(), "/yellowcard/travel-rule");
    expect((await harness.send({ body: "{}", headers: { "content-type": "application/json" } })).status).toBe(404);
    await harness.close();
  });

  it("answers 500 when the app was created without rawBody", async () => {
    const queue = new MemoryEventQueue();
    const app = await nestApp({ receiver: new WebhookReceiver({ secrets, queue }) }, {});
    const harness = httpHarness(app.getHttpServer() as import("node:http").Server, () => app.close(), "/yellowcard/webhooks");
    const body = JSON.stringify(fiatPayload);
    expect(await harness.send({ body, headers: signed(body) })).toBe(500);
    expect(queue.size).toBe(0);
    await harness.close();
  });

  it("mounts on a custom path and starts and stops the worker and reconciler with the app", async () => {
    const processor = { start: vi.fn(), stop: vi.fn(() => Promise.resolve()) };
    const reconciler = { start: vi.fn(), stop: vi.fn(() => Promise.resolve()) };
    const queue = new MemoryEventQueue();
    const app = await nestApp({ path: "hooks/yc", receiver: new WebhookReceiver({ secrets, queue }), processor, reconciler });
    expect(processor.start).toHaveBeenCalledTimes(1);
    expect(reconciler.start).toHaveBeenCalledTimes(1);

    const harness = httpHarness(app.getHttpServer() as import("node:http").Server, () => app.close(), "/hooks/yc");
    const body = JSON.stringify(fiatPayload);
    expect(await harness.send({ body, headers: signed(body) })).toBe(200);
    await harness.close();
    expect(processor.stop).toHaveBeenCalledTimes(1);
    expect(reconciler.stop).toHaveBeenCalledTimes(1);
  });

  it("builds options with forRootAsync and injected providers", async () => {
    const queue = new MemoryEventQueue();
    const CONFIG = Symbol("CONFIG");
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- a bare module class, as Nest expects
    class ConfigModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [
        YellowCardWebhookModule.forRootAsync({
          imports: [{ module: ConfigModule, providers: [{ provide: CONFIG, useValue: { secrets } }], exports: [CONFIG], global: false }],
          inject: [CONFIG],
          useFactory: (config: { secrets: typeof secrets }) => ({ receiver: new WebhookReceiver({ secrets: config.secrets, queue }) }),
        }),
      ],
    }).compile();
    const resolved = moduleRef.get<YellowCardModuleOptions>(YELLOWCARD_MODULE_OPTIONS);
    expect(resolved.receiver).toBeInstanceOf(WebhookReceiver);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Nest types its options as a class
    const app = moduleRef.createNestApplication({ rawBody: true, logger: false });
    await app.listen(0, LOOPBACK);
    const harness = httpHarness(app.getHttpServer() as import("node:http").Server, () => app.close(), "/yellowcard/webhooks");
    const body = JSON.stringify(fiatPayload);
    expect(await harness.send({ body, headers: signed(body) })).toBe(200);
    await harness.close();
    expect(queue.size).toBe(1);
  });

  it("does not echo rejection details in the response body", async () => {
    const app = await nestApp({ receiver: new WebhookReceiver({ secrets, queue: new MemoryEventQueue() }) });
    const port = String(((app.getHttpServer() as import("node:http").Server).address() as AddressInfo).port);
    const body = JSON.stringify({ ...fiatPayload, apiKey: "unknown-key" });
    const response = await fetch(`http://${LOOPBACK}:${port}/yellowcard/webhooks`, { method: "POST", body, headers: signed(body) });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toMatch(/unknown_api_key|signature/);
    await app.close();
  });
});

// ---------------------------------------------------------------- Next.js

receiverContract("Next.js route handler", {
  peerAddress: LOOPBACK,
  mount(receiver) {
    const POST = yellowCardWebhookRoute(receiver, { getRemoteAddress: (req) => req.headers.get("x-real-ip") });
    return Promise.resolve({
      send: async ({ body, headers }) =>
        (await POST(new Request("http://localhost/api/yc", { method: "POST", body, headers: { ...headers, "x-real-ip": LOOPBACK } }))).status,
      close: () => Promise.resolve(),
    });
  },
});

travelRuleContract("Next.js route handler", {
  mount(callback: TravelRuleCallback) {
    const POST = yellowCardTravelRuleRoute(callback);
    return Promise.resolve({
      send: async ({ body, headers }) => {
        const response = await POST(new Request("http://localhost/api/tr", { method: "POST", body, headers }));
        return { status: response.status, contentType: response.headers.get("content-type"), text: await response.text() };
      },
      close: () => Promise.resolve(),
    });
  },
});

describe("Next.js adapter", () => {
  it("passes no remote address unless getRemoteAddress is given", async () => {
    const handle = vi.fn(() => Promise.resolve({ outcome: "accepted", status: 200, key: "k" } as const));
    await yellowCardWebhookRoute({ handle })(new Request("http://localhost/", { method: "POST", body: "{}", headers: { "x-real-ip": "1.2.3.4" } }));
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ remoteAddress: null }));
  });

  describe("cron route", () => {
    const authorize = (req: Request) => req.headers.get("authorization") === "Bearer s3cret";
    const call = (route: (req: Request) => Promise<Response>, token = "s3cret") =>
      route(new Request("http://localhost/api/cron", { headers: { authorization: `Bearer ${token}` } }));

    it("rejects unauthorized calls without running anything", async () => {
      const processor = { drain: vi.fn() };
      expect((await call(yellowCardCronRoute({ processor, authorize }), "wrong")).status).toBe(401);
      expect(processor.drain).not.toHaveBeenCalled();
    });

    it("reconciles, then drains, and returns counts only", async () => {
      const order: string[] = [];
      const reconciler = {
        runOnce: () => {
          order.push("reconcile");
          return Promise.resolve({ scanned: 3, recovered: [{ id: "secret-id", sequenceId: "Jane Doe" }], startDate: "2026-12-08" });
        },
      };
      const processor = {
        drain: () => {
          order.push("drain");
          return Promise.resolve({ leased: 1, processed: 1 });
        },
      };
      const response = await call(yellowCardCronRoute({ processor, reconciler, authorize }));
      expect(order).toEqual(["reconcile", "drain"]);
      expect(await response.json()).toEqual({ reconciled: { scanned: 3, recovered: 1 }, processed: { leased: 1, processed: 1 } });
    });

    it("answers 500 when a step fails", async () => {
      const processor = { drain: () => Promise.reject(new Error("db down")) };
      expect((await call(yellowCardCronRoute({ processor, authorize }))).status).toBe(500);
    });
  });
});
