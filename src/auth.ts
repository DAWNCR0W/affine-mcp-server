import { fetch } from "undici";

import { AFFINE_CLIENT_VERSION } from "./config.js";
import { fetchResponseBody } from "./util/httpResponse.js";

const AUTH_FETCH_TIMEOUT_MS = 30_000;

function cookieExpiresAt(raw: string, now: number): number | undefined {
  const maxAge = raw.match(/;\s*max-age\s*=\s*(-?\d+)\s*(?:;|$)/i);
  const expires = raw.match(/;\s*expires\s*=\s*([^;]+)/i);
  const deadline = maxAge ? now + Number(maxAge[1]) * 1000
    : expires ? Date.parse(expires[1]) : NaN;
  return Number.isFinite(deadline) ? deadline : undefined;
}

/** Reject cookie values containing CR/LF to prevent header injection. */
function assertNoCRLF(value: string, label: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`${label} contains illegal CR/LF characters`);
  }
}

/**
 * Sign-in owns its JSON request framing and establishes a fresh session cookie.
 */
function sanitizeSignInHeaders(headers?: Record<string, string>): Record<string, string> {
  if (!headers) return {};
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) =>
      !/^(authorization|cookie|content-type|content-length|transfer-encoding)$/i.test(name)),
  );
}

/** Case-insensitive presence check — HTTP header names are case-insensitive. */
function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/**
 * Exchange email/password for a session cookie.
 *
 * `configuredHeaders` (typically `config.headers` from `AFFINE_HEADERS_JSON`)
 * is merged after the defaults so an explicit `x-affine-version` override wins,
 * matching how the GraphQL/REST paths honor the same override.
 */
export async function loginWithPassword(
  baseUrl: string,
  email: string,
  password: string,
  configuredHeaders?: Record<string, string>,
): Promise<{ cookieHeader: string; expiresAt?: number }> {
  const url = `${baseUrl.replace(/\/$/, "")}/api/auth/sign-in`;
  // Configured headers first so an explicit override wins; only supply the
  // default version when the caller did not set one in any casing, so Fetch
  // can't coalesce two `x-affine-version` casings into one comma-joined value.
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...sanitizeSignInHeaders(configuredHeaders),
  };
  if (!hasHeader(headers, "x-affine-version")) {
    headers["x-affine-version"] = AFFINE_CLIENT_VERSION;
  }
  const { response: res } = await fetchResponseBody(
    signal => fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ email, password }),
      redirect: "manual",
      signal,
    }),
    { label: "Sign-in request", timeoutMs: AUTH_FETCH_TIMEOUT_MS },
  );
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Sign-in request returned an HTTP ${res.status} redirect. Check AFFINE_BASE_URL.`);
  }
  if (!res.ok) {
    throw new Error(`Sign-in failed: HTTP ${res.status}`);
  }
  const anyHeaders = res.headers as any;
  let setCookies: string[] = [];
  if (typeof anyHeaders.getSetCookie === "function") {
    setCookies = anyHeaders.getSetCookie();
  } else {
    const sc = res.headers.get("set-cookie");
    if (sc) setCookies = [sc];
  }
  if (!setCookies.length) {
    throw new Error("Sign-in succeeded but no Set-Cookie received");
  }
  const now = Date.now();
  const usableCookies = setCookies.flatMap(raw => {
    const pair = raw.split(";", 1)[0].trim();
    return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[^;\s]+$/.test(pair) ? [{ pair, expiresAt: cookieExpiresAt(raw, now) }] : [];
  });
  if (!usableCookies.length) throw new Error("Sign-in succeeded but no usable cookies were received");
  const activeCookies = usableCookies.filter(cookie => cookie.expiresAt === undefined || cookie.expiresAt > now);
  if (!activeCookies.length) throw new Error("Sign-in returned an expired session cookie.");
  const cookieHeader = activeCookies.map(cookie => cookie.pair).join("; ");
  assertNoCRLF(cookieHeader, "Cookie header from sign-in");
  const deadlines = activeCookies.flatMap(cookie => cookie.expiresAt === undefined ? [] : [cookie.expiresAt]);
  return { cookieHeader, expiresAt: deadlines.length ? Math.min(...deadlines) : undefined };
}
