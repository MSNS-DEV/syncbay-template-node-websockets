import { describe, expect, it } from "vitest";
import { brandCss, escapeHtml, renderIndex } from "../../src/server/app.ts";
import { loadConfig } from "../../src/server/config.ts";
import { createLogger } from "../../src/server/logger.ts";

const base = { REDIS_URL: "redis://localhost:6379", SESSION_SECRET: "x".repeat(32) };

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      PORT: 3000,
      COOKIE_SECURE: "auto",
      SEED_DEMO_DATA: true,
      BRAND_NAME: "Syncbay",
      BRAND_PRIMARY: "#06b6d4",
      LOG_LEVEL: "info",
    });
    expect(c.BRAND_LOGO_URL).toBeUndefined();
  });
  it("fails fast with every problem listed", () => {
    expect(() => loadConfig({})).toThrow(/REDIS_URL is required[\s\S]*SESSION_SECRET is required/);
    expect(() => loadConfig({ ...base, SESSION_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...base, REDIS_URL: "http://x" })).toThrow(/redis:\/\//);
    expect(() => loadConfig({ ...base, BRAND_PRIMARY: "red" })).toThrow(/hex colour/);
    expect(() => loadConfig({ ...base, BRAND_LOGO_URL: "javascript:alert(1)" })).toThrow(/BRAND_LOGO_URL/);
  });
  it("parses booleans and treats empty strings as unset", () => {
    expect(loadConfig({ ...base, SEED_DEMO_DATA: "false", BRAND_LOGO_URL: "" }).SEED_DEMO_DATA).toBe(false);
    expect(loadConfig({ ...base, PORT: "" }).PORT).toBe(3000);
  });
});

describe("branding", () => {
  it("escapes the brand name and logo URL", () => {
    const html = renderIndex("<title>%BRAND_NAME%</title>%BRAND_LOGO%<b>%BRAND_NAME%</b>", {
      BRAND_NAME: '<img src=x onerror="1">',
      BRAND_LOGO_URL: 'https://cdn.example.com/l.png?a="b"',
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;1&quot;&gt;");
    expect(html).toContain('src="https://cdn.example.com/l.png?a=&quot;b&quot;"');
    expect(html.match(/&lt;img/g)).toHaveLength(2);
  });
  it("renders a mark when no logo is set", () => {
    expect(renderIndex("%BRAND_LOGO%", { BRAND_NAME: "X", BRAND_LOGO_URL: undefined })).toContain(
      "brand-mark",
    );
  });
  it("emits CSS variables", () => {
    expect(brandCss({ BRAND_NAME: 'A "B"', BRAND_PRIMARY: "#112233" })).toBe(
      ':root{--brand-primary:#112233;--brand-name:"A \\"B\\"";}\n',
    );
  });
  it("escapeHtml covers all five characters", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
});

describe("logger", () => {
  it("writes one JSON line per entry, filtered by level, with error stacks", () => {
    const lines: string[] = [];
    const log = createLogger("info", (l) => lines.push(l));
    log.debug("hidden");
    log.info("hello", { a: 1 });
    log.error("boom", { err: new Error("bad") });
    expect(lines).toHaveLength(2);
    const [first, second] = lines.map((l) => JSON.parse(l));
    expect(first).toMatchObject({ level: "info", msg: "hello", a: 1 });
    expect(second.err.message).toBe("bad");
    expect(second.err.stack).toContain("Error: bad");
    expect(lines.every((l) => l.endsWith("\n"))).toBe(true);
  });
});
