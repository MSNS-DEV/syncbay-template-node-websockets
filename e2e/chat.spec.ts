import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";

const SHOTS = "docs/screenshots";
const A = process.env.APP_URL ?? `http://localhost:${process.env.APP_PORT ?? "3000"}`;
const B = process.env.APP_URL_B ?? `http://localhost:${process.env.APP_PORT_B ?? "3001"}`;

/** Collects CSP violations and uncaught errors so a test can assert there were none. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && /Content Security Policy|Refused to/i.test(m.text())) problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(e.message));
  return problems;
}

const execFileAsync = promisify(execFile);
// The restart test drives the compose stack the tests run against (COMPOSE_PROJECT_NAME is honoured).
const COMPOSE_FILES = ["-f", "compose.yaml", "-f", "compose.scale.yaml"];

const uid = () => Math.random().toString(36).slice(2, 7);

async function enter(
  browser: Browser,
  name: string,
  base = A,
  opts: { colorScheme?: "light" | "dark" } = {},
): Promise<{ ctx: BrowserContext; page: Page; problems: string[] }> {
  const ctx = await browser.newContext({ baseURL: base, viewport: { width: 1280, height: 800 }, ...opts });
  const page = await ctx.newPage();
  const problems = watch(page);
  await page.goto("/");
  await page.getByLabel("Display name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("#conn-status")).toHaveText("Online");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^# /);
  return { ctx, page, problems };
}

async function createRoom(page: Page, name: string) {
  await page.getByLabel("New room name").fill(name);
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`# ${name}`);
}

async function openRoom(page: Page, name: string) {
  await page
    .getByRole("navigation")
    .getByRole("button", { name: new RegExp(`# ${name}`) })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`# ${name}`);
}

async function send(page: Page, text: string) {
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByLabel("Message", { exact: true }).press("Enter");
}

test("health endpoint reports Redis", async ({ request }) => {
  const res = await request.get("/health");
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ status: "ok", checks: { redis: "ok" } });
});

test("name validation error", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Display name", { exact: true }).fill("<script>");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("#name-error")).toContainText("letters, digits");
  await expect(page.getByLabel("Display name", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await page.screenshot({ path: `${SHOTS}/name-light.png` });
});

test("two users chat with presence, typing and literal HTML", async ({ browser }) => {
  const room = `Launch ${uid()}`;
  const ada = await enter(browser, "Ada");
  await createRoom(ada.page, room);
  const bob = await enter(browser, "Bob");
  await openRoom(bob.page, room);

  // presence on both sides
  for (const p of [ada.page, bob.page]) {
    await expect(p.locator("#presence-list li")).toHaveCount(2);
    await expect(p.locator("#presence-count")).toHaveText("2");
  }
  await expect(ada.page.locator("#presence-list")).toContainText("Ada (you)");
  await expect(ada.page.locator("#presence-list")).toContainText("Bob");

  // typing indicator
  await bob.page.getByLabel("Message", { exact: true }).pressSequentially("hel");
  await expect(ada.page.locator("#typing")).toHaveText("Bob is typing…");
  await send(bob.page, "hello Ada");
  await expect(ada.page.locator("#typing")).toHaveText("");
  await expect(ada.page.locator(".msg").last()).toContainText("hello Ada");

  // HTML is shown literally, never rendered
  const html = "<img src=x onerror=\"document.title='pwned'\"><b>bold?</b>";
  await send(ada.page, html);
  for (const p of [ada.page, bob.page]) {
    await expect(p.locator(".msg-text").last()).toHaveText(html);
    await expect(p.locator(".messages img, .messages b")).toHaveCount(0);
  }
  await expect(bob.page).not.toHaveTitle("pwned");
  await send(bob.page, "Ship it on Friday? 🚀");
  await expect(ada.page.locator(".msg-text").last()).toHaveText("Ship it on Friday? 🚀");

  // history after reload
  await bob.page.reload();
  await expect(bob.page.locator(".msg-text")).toHaveText(["hello Ada", html, "Ship it on Friday? 🚀"]);

  await ada.page.screenshot({ path: `${SHOTS}/home-light.png` });

  // leaving updates presence
  await bob.ctx.close();
  await expect(ada.page.locator("#presence-list li")).toHaveCount(1);
  expect(ada.problems).toEqual([]);
  await ada.ctx.close();
});

test("dark mode follows the system and the toggle", async ({ browser }) => {
  const { ctx, page, problems } = await enter(browser, "Nyx", A, { colorScheme: "dark" });
  await openRoom(page, "General");
  await send(page, "Good evening from dark mode");
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(await bg()).toBe("rgb(13, 17, 23)");
  await expect(page.getByRole("button", { name: "Dark mode" })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: `${SHOTS}/home-dark.png` });
  await page.getByRole("button", { name: "Dark mode" }).click();
  expect(await bg()).toBe("rgb(246, 247, 249)");
  await page.reload();
  expect(await bg()).toBe("rgb(246, 247, 249)"); // remembered
  await page.getByRole("button", { name: "Dark mode" }).click();
  expect(await bg()).toBe("rgb(13, 17, 23)");
  expect(problems).toEqual([]);
  await ctx.close();
});

test("a message sent through instance A reaches a client on instance B", async ({ browser }) => {
  const room = `Scale ${uid()}`;
  const a = await enter(browser, "Alice A", A);
  await createRoom(a.page, room);
  const b = await enter(browser, "Bruno B", B);
  await openRoom(b.page, room);
  await expect(a.page.locator("#presence-list li")).toHaveCount(2);
  await expect(b.page.locator("#presence-list li")).toHaveCount(2);
  await send(a.page, "sent via instance A");
  await expect(b.page.locator(".msg-text").last()).toHaveText("sent via instance A");
  await send(b.page, "answered via instance B");
  await expect(a.page.locator(".msg-text").last()).toHaveText("answered via instance B");
  await b.page.screenshot({ path: `${SHOTS}/scale-instance-b.png` });
  await b.page.getByLabel("Message", { exact: true }).pressSequentially("typing on B");
  await expect(a.page.locator("#typing")).toHaveText("Bruno B is typing…");
  await a.ctx.close();
  await b.ctx.close();
});

test("rate limit kicks in after 10 messages in 10 s", async ({ browser }) => {
  const { ctx, page } = await enter(browser, "Speedy");
  await createRoom(page, `Flood ${uid()}`);
  for (let i = 1; i <= 10; i++) {
    await send(page, `burst ${i}`);
    await expect(page.locator(".msg-text").last()).toHaveText(`burst ${i}`);
  }
  await send(page, "one too many");
  await expect(page.locator("#composer-error")).toContainText("Slow down");
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("one too many");
  await expect(page.locator(".msg-text")).toHaveCount(10);
  await ctx.close();
});

test("message length is limited to 2000 characters", async ({ browser }) => {
  const { ctx, page } = await enter(browser, "Verbose");
  await createRoom(page, `Long ${uid()}`);
  await page.getByLabel("Message", { exact: true }).fill("x".repeat(2100));
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("x".repeat(2000)); // maxlength
  await expect(page.locator("#char-count")).toHaveText("2000");
  await ctx.close();
});

test("reconnects, re-joins and catches up after instance B restarts", async ({ browser }) => {
  const room = `Restart ${uid()}`;
  const a = await enter(browser, "Stable A", A);
  await createRoom(a.page, room);
  const b = await enter(browser, "Roaming B", B);
  await openRoom(b.page, room);
  await expect(a.page.locator("#presence-list li")).toHaveCount(2);

  // Restart the second app container (SIGTERM → graceful shutdown → start).
  const restart = execFileAsync("docker", ["compose", ...COMPOSE_FILES, "restart", "-t", "10", "app2"]);
  await expect(b.page.locator("#conn-status")).not.toHaveText("Online", { timeout: 15_000 });
  await expect(b.page.getByLabel("Message", { exact: true })).toBeDisabled();
  await expect(a.page.locator("#presence-list li")).toHaveCount(1, { timeout: 15_000 }); // B left on shutdown
  await send(a.page, "sent while B was away");
  await restart;

  await expect(b.page.locator("#conn-status")).toHaveText("Online", { timeout: 30_000 });
  await expect(b.page.locator(".msg-text").last()).toHaveText("sent while B was away");
  await expect(a.page.locator("#presence-list li")).toHaveCount(2);
  await send(b.page, "back online");
  await expect(a.page.locator(".msg-text").last()).toHaveText("back online");
  await a.ctx.close();
  await b.ctx.close();
});

test("mobile layout at 360 px", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: A, viewport: { width: 360, height: 740 } });
  const page = await ctx.newPage();
  await page.goto("/");
  await page.getByLabel("Display name", { exact: true }).fill("Mobi");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("#conn-status")).toHaveText("Online");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
  await ctx.close();
});
