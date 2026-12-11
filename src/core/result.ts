/**
 * Typed result model (FR-9). Expected failures (a bad signature, a malformed
 * payload) are returned as values, never thrown; only programmer errors such
 * as a missing secret in the signer's config throw.
 */
export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** A failure with a stable machine-readable `code` and a human-readable `message`. */
export interface YcError<Code extends string> {
  readonly code: Code;
  readonly message: string;
}

export function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value };
}

export function err<Code extends string>(code: Code, message: string): { readonly ok: false; readonly error: YcError<Code> } {
  return { ok: false, error: { code, message } };
}
