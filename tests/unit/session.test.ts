import { describe, expect, it } from "vitest";
import {
  csrfToken,
  isSameOrigin,
  newUserId,
  parseCookies,
  signUserId,
  verifyCsrf,
  verifyUserCookie,
} from "../../src/server/session.ts";

const SECRET = "s".repeat(64);

describe("signed user cookie", () => {
  it("round-trips a fresh id", () => {
    const id = newUserId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(verifyUserCookie(SECRET, signUserId(SECRET, id))).toBe(id);
  });
  it("rejects tampering, other secrets and garbage", () => {
    const id = newUserId();
    const value = signUserId(SECRET, id);
    const other = newUserId();
    expect(verifyUserCookie(SECRET, `${other}${value.slice(id.length)}`)).toBeNull();
    expect(verifyUserCookie("t".repeat(64), value)).toBeNull();
    expect(verifyUserCookie(SECRET, value.slice(0, -2))).toBeNull();
    expect(verifyUserCookie(SECRET, undefined)).toBeNull();
    expect(verifyUserCookie(SECRET, "nodot")).toBeNull();
    expect(verifyUserCookie(SECRET, "short.sig")).toBeNull();
  });
});

describe("csrf", () => {
  it("binds the token to the user", () => {
    const a = newUserId();
    const b = newUserId();
    expect(verifyCsrf(SECRET, a, csrfToken(SECRET, a))).toBe(true);
    expect(verifyCsrf(SECRET, b, csrfToken(SECRET, a))).toBe(false);
    expect(verifyCsrf(SECRET, a, undefined)).toBe(false);
    expect(csrfToken(SECRET, a)).not.toBe(signUserId(SECRET, a).split(".")[1]);
  });
});

describe("parseCookies", () => {
  it("parses, decodes and keeps the first value", () => {
    expect(parseCookies('a=1; b="two"; c=x%20y; a=3; bad; =v')).toEqual({ a: "1", b: "two", c: "x y" });
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies("d=%E0%A4%A")).toEqual({ d: "%E0%A4%A" });
  });
});

describe("isSameOrigin", () => {
  it("allows missing Origin and matching hosts", () => {
    expect(isSameOrigin(undefined, ["localhost:3000"])).toBe(true);
    expect(isSameOrigin("http://localhost:3000", ["localhost:3000"])).toBe(true);
    expect(isSameOrigin("https://chat.example.com", ["10.0.0.1:3000", "chat.example.com"])).toBe(true);
    expect(isSameOrigin("https://Chat.Example.com", ["chat.example.com, proxy"])).toBe(true);
  });
  it("refuses other origins", () => {
    expect(isSameOrigin("https://evil.example", ["localhost:3000"])).toBe(false);
    expect(isSameOrigin("http://localhost:3001", ["localhost:3000"])).toBe(false);
    expect(isSameOrigin("null", ["localhost:3000"])).toBe(false);
    expect(isSameOrigin("http://localhost:3000", [undefined])).toBe(false);
  });
});
