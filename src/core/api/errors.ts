/**
 * A failed Yellow Card API call. The message names the method, path and
 * status only; response bodies are never included because they can carry
 * customer data. `code` is Yellow Card's error code when the body has one.
 */
export class YellowCardApiError extends Error {
  override readonly name = "YellowCardApiError";

  constructor(
    readonly method: string,
    readonly path: string,
    /** HTTP status, or `null` for network errors and timeouts. */
    readonly status: number | null,
    readonly code: string | null,
    options?: { cause?: unknown },
  ) {
    const what = status === null ? (code ?? "network error") : `HTTP ${String(status)}${code ? ` (${code})` : ""}`;
    super(`Yellow Card API ${method} ${path} failed: ${what}.`, options);
  }

  /** 429, 5xx, network errors and timeouts are worth retrying. */
  get retryable(): boolean {
    return this.status === null || this.status === 429 || this.status >= 500;
  }
}
