import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const COOKIE_NAME = "sb_chat";
const USER_ID = /^[A-Za-z0-9_-]{22}$/;

function mac(secret: string, purpose: string, value: string): string {
  return createHmac("sha256", secret).update(`${purpose}:${value}`).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function newUserId(): string {
  return randomBytes(16).toString("base64url");
}

/** Cookie value: `<userId>.<hmac>`. */
export function signUserId(secret: string, userId: string): string {
  return `${userId}.${mac(secret, "session", userId)}`;
}

/** Returns the user id of a valid cookie value, else null. */
export function verifyUserCookie(secret: string, value: string | undefined): string | null {
  if (!value) return null;
  const dot = value.indexOf(".");
  if (dot < 0) return null;
  const userId = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!USER_ID.test(userId)) return null;
  return safeEqual(sig, mac(secret, "session", userId)) ? userId : null;
}

export function csrfToken(secret: string, userId: string): string {
  return mac(secret, "csrf", userId);
}

export function verifyCsrf(secret: string, userId: string, token: string | undefined): boolean {
  return typeof token === "string" && safeEqual(token, csrfToken(secret, userId));
}

/** Minimal RFC 6265 cookie header parser (first value wins). */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || name in out) continue;
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

/**
 * True when the Origin header (if any) names a host the request was sent to: the `Host` header, or
 * the first `X-Forwarded-Host` set by a reverse proxy in front of the app.
 */
export function isSameOrigin(origin: string | undefined, hosts: Array<string | undefined>): boolean {
  if (!origin) return true; // non-browser clients and some same-origin requests omit it
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  return hosts.some((h) => typeof h === "string" && h.split(",")[0]?.trim().toLowerCase() === originHost);
}
