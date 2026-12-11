import {
  Controller,
  type DynamicModule,
  HttpCode,
  HttpException,
  Inject,
  type InjectionToken,
  type ModuleMetadata,
  type OptionalFactoryDependency,
  Post,
  Req,
} from "@nestjs/common";
import { type NodeLikeRequest, RAW_BODY_REQUIRED, type WebhookReceiverLike, socketAddress } from "./shared.js";

/** The request fields the controller reads, on the Express or Fastify platform. */
export interface NestLikeRequest extends NodeLikeRequest {
  /** Present when the app is created with `NestFactory.create(AppModule, { rawBody: true })`. */
  readonly rawBody?: unknown;
  readonly body?: unknown;
  /** Fastify exposes the Node request here. */
  readonly raw?: { readonly socket?: { readonly remoteAddress?: string | undefined } } | undefined;
}

/** Something with a polling loop, e.g. a `Processor` or `Reconciler`. */
export interface Startable {
  start(): void;
  stop(): Promise<void>;
}

export interface YellowCardModuleOptions {
  readonly receiver: WebhookReceiverLike;
  /** Started when the application boots and stopped on shutdown. */
  readonly processor?: Startable;
  /** Started when the application boots and stopped on shutdown. */
  readonly reconciler?: Startable;
  /**
   * The peer address used for the IP allowlist. Defaults to the socket address.
   * Behind a proxy, return the address your proxy reports, never a raw client-supplied header.
   */
  readonly getRemoteAddress?: (request: NestLikeRequest) => string | null | undefined;
}

export interface YellowCardModuleAsyncOptions {
  /** Route for the webhook endpoint. Default `yellowcard/webhooks`. */
  readonly path?: string;
  readonly imports?: ModuleMetadata["imports"];
  readonly inject?: (InjectionToken | OptionalFactoryDependency)[];
  readonly useFactory: (...args: never[]) => YellowCardModuleOptions | Promise<YellowCardModuleOptions>;
}

/** Injection token for the resolved {@link YellowCardModuleOptions}. */
export const YELLOWCARD_MODULE_OPTIONS = Symbol("YELLOWCARD_MODULE_OPTIONS");

const DEFAULT_PATH = "yellowcard/webhooks";

const REASONS: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  503: "Service Unavailable",
};

/**
 * NestJS module for Yellow Card webhooks (FR-11). Registers `POST <path>`,
 * which verifies, stores and acknowledges each webhook, and starts and stops
 * an optional processor and reconciler with the application.
 *
 * Signatures are checked over the raw body, so create the app with
 * `rawBody: true`:
 *
 * ```ts
 * const app = await NestFactory.create(AppModule, { rawBody: true });
 * ```
 *
 * ```ts
 * @Module({ imports: [YellowCardWebhookModule.forRoot({ receiver, processor, reconciler })] })
 * export class AppModule {}
 * ```
 */
// A static-only class is the NestJS convention for dynamic modules.
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class YellowCardWebhookModule {
  static forRoot(options: YellowCardModuleOptions & { readonly path?: string }): DynamicModule {
    return build(options.path, [], { provide: YELLOWCARD_MODULE_OPTIONS, useValue: options });
  }

  /** Like `forRoot`, with options built by a factory that can inject other providers (e.g. `ConfigService`). */
  static forRootAsync(options: YellowCardModuleAsyncOptions): DynamicModule {
    return build(options.path, options.imports ?? [], {
      provide: YELLOWCARD_MODULE_OPTIONS,
      useFactory: options.useFactory as (...args: unknown[]) => YellowCardModuleOptions | Promise<YellowCardModuleOptions>,
      inject: options.inject ?? [],
    });
  }
}

function build(path: string | undefined, imports: NonNullable<ModuleMetadata["imports"]>, optionsProvider: NonNullable<ModuleMetadata["providers"]>[number]): DynamicModule {
  return {
    module: YellowCardWebhookModule,
    imports,
    controllers: [webhookController(path ?? DEFAULT_PATH)],
    providers: [optionsProvider, YellowCardLifecycle],
    exports: [YELLOWCARD_MODULE_OPTIONS],
  };
}

/**
 * Builds the controller for a given path. Nest reads routes from decorator
 * metadata, so the path has to be fixed when the class is decorated.
 * Decorators are applied as plain function calls, so neither this package nor
 * your app needs `experimentalDecorators` or `emitDecoratorMetadata` for it.
 */
function webhookController(path: string): new (options: YellowCardModuleOptions) => unknown {
  class YellowCardWebhookController {
    constructor(private readonly options: YellowCardModuleOptions) {}

    async handle(request: NestLikeRequest): Promise<void> {
      const rawBody = request.rawBody instanceof Uint8Array ? request.rawBody : request.body instanceof Uint8Array ? request.body : undefined;
      if (!rawBody) {
        // A plain Error: Nest logs it and answers 500 without exposing the message.
        throw new Error(`${RAW_BODY_REQUIRED}Create the app with NestFactory.create(AppModule, { rawBody: true }).`);
      }
      const remoteAddress = this.options.getRemoteAddress
        ? this.options.getRemoteAddress(request)
        : (socketAddress(request) ?? request.raw?.socket?.remoteAddress);
      const result = await this.options.receiver.handle({ rawBody, headers: request.headers, remoteAddress });
      if (result.status !== 200) throw new HttpException(REASONS[result.status] ?? "Error", result.status);
    }
  }

  Inject(YELLOWCARD_MODULE_OPTIONS)(YellowCardWebhookController, undefined, 0);
  Req()(YellowCardWebhookController.prototype, "handle", 0);
  decorateMethod(YellowCardWebhookController.prototype, "handle", Post(), HttpCode(200));
  Controller(path)(YellowCardWebhookController);
  return YellowCardWebhookController;
}

/** Starts the processor and reconciler on bootstrap and stops them on shutdown. */
class YellowCardLifecycle {
  constructor(private readonly options: YellowCardModuleOptions) {}

  onApplicationBootstrap(): void {
    this.options.processor?.start();
    this.options.reconciler?.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await Promise.all([this.options.reconciler?.stop(), this.options.processor?.stop()]);
  }
}
Inject(YELLOWCARD_MODULE_OPTIONS)(YellowCardLifecycle, undefined, 0);

function decorateMethod(prototype: object, key: string, ...decorators: MethodDecorator[]): void {
  let descriptor = Object.getOwnPropertyDescriptor(prototype, key);
  if (!descriptor) throw new Error(`decorateMethod: ${key} is not defined.`);
  // Same order as stacked decorators: the last one listed applies first.
  for (const decorator of [...decorators].reverse()) {
    descriptor = (decorator(prototype, key, descriptor) as PropertyDescriptor | undefined) ?? descriptor;
  }
  Object.defineProperty(prototype, key, descriptor);
}
