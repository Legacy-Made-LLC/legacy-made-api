/**
 * The client's IP address, for rate limiting and audit logs.
 *
 * - `X-Real-IP` first: Railway's public edge sets it to the connecting
 *   client's address and overwrites any copy the client sent.
 * - Otherwise `req.ip` (local dev, or a caller that skipped the edge).
 *
 * Not `X-Forwarded-For`: Railway rebuilds it and doesn't guarantee its entry
 * count or order. Not `req.ip` first: without `trust proxy` it's the edge
 * proxy's address, shared by many users.
 *
 * Trust boundary: requests over Railway private networking
 * (`*.railway.internal`) or a TCP proxy skip the edge, so such a caller can
 * send any `X-Real-IP`. Only services in the same Railway environment can do
 * that.
 *
 * @param req the Express request (or anything with `headers` and `ip`).
 * @returns the IP address, or undefined when there's no source.
 */
export function clientIp(req: {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
}): string | undefined {
  const header = req.headers?.['x-real-ip'];
  // Node joins repeated custom headers with ", "; take the first value
  const raw = Array.isArray(header) ? header[0] : header;
  const first = raw?.split(',')[0]?.trim();
  return first || req.ip;
}
