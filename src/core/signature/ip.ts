/**
 * Defense-in-depth check against Yellow Card's static webhook IP(s) (FR-1).
 * Never a substitute for signature verification.
 *
 * Matching is exact after trimming and stripping an IPv4-mapped IPv6 prefix
 * (`::ffff:203.0.113.7` matches `203.0.113.7`), which is how Node reports IPv4
 * peers on dual-stack sockets. Pass the socket's remote address; only use a
 * forwarded-for header if your proxy sets it and strips client-supplied values.
 */
export function isIpAllowed(ip: string | null | undefined, allowlist: readonly string[]): boolean {
  if (!ip) return false;
  const candidate = normalizeIp(ip);
  return allowlist.some((allowed) => normalizeIp(allowed) === candidate);
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim().toLowerCase();
  return trimmed.startsWith("::ffff:") && trimmed.includes(".") ? trimmed.slice("::ffff:".length) : trimmed;
}
