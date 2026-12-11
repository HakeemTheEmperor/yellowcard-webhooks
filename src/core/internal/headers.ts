/**
 * Request headers as frameworks expose them: a fetch `Headers` object (Next.js,
 * edge runtimes) or a Node-style record whose values may be arrays (Express,
 * NestJS, node:http).
 */
export type HeadersInput =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** A single header value, `undefined` when absent, or `"multiple"` when sent more than once. */
export type HeaderValue = { readonly kind: "single"; readonly value: string } | { readonly kind: "absent" } | { readonly kind: "multiple" };

/** Reads a header case-insensitively. */
export function readHeader(headers: HeadersInput, name: string): HeaderValue {
  if (typeof headers.get === "function") {
    // fetch Headers join repeated values with ", "; a base64 signature never contains a comma.
    const value = (headers as { get(name: string): string | null }).get(name);
    if (value === null) return { kind: "absent" };
    return value.includes(",") ? { kind: "multiple" } : { kind: "single", value };
  }

  const wanted = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of Object.entries(headers as Readonly<Record<string, string | readonly string[] | undefined>>)) {
    if (key.toLowerCase() !== wanted || value === undefined) continue;
    if (typeof value === "string") values.push(value);
    else values.push(...value);
  }
  if (values.length === 0) return { kind: "absent" };
  if (values.length > 1) return { kind: "multiple" };
  return { kind: "single", value: values[0] ?? "" };
}
