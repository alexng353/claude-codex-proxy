import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveWeeklyCap, isUnavailable, listAccounts, observeRateLimit, pickAccount, resetAccountState, weeklyRange } from "../src/accounts";
import { decideLead, MIN_DWELL_MS, orderNotices, USAGE_FRESH_MS, type OrderState, type Part } from "../src/account-order";

// q proxy-account-auto-order-followup: review round 2 (G-H2 and three Mediums).
const keys = ["CLAUDE_ACCOUNT_ORDER", "CLAUDE_ACCOUNT_WEEKLY_CAP", "CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY", "CLAUDE_ACCOUNT_AUTO_ORDER", "PROXY_STATE_DIR", "CLAUDE_CONFIG_DIR"];
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetAccountState();
});

const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 365 * 86_400_000 } });

async function setup(defaultLogin = LOGIN) {
  const directory = await mkdtemp(join(tmpdir(), "claude-codex-proxy-auto-order-followup-"));
  const work = join(directory, "state", "accounts", "work");
  await mkdir(work, { recursive: true });
  await writeFile(join(work, ".credentials.json"), LOGIN);
  await mkdir(join(directory, "base"), { recursive: true });
  await writeFile(join(directory, "base", ".credentials.json"), defaultLogin);
  process.env.PROXY_STATE_DIR = join(directory, "state");
  process.env.CLAUDE_CONFIG_DIR = join(directory, "base");
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
  for (const key of ["CLAUDE_ACCOUNT_WEEKLY_CAP", "CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY", "CLAUDE_ACCOUNT_AUTO_ORDER"]) delete process.env[key];
  return directory;
}

const week = (utilization: number, resetsAt = Date.now() / 1000 + 86_400) => ({
  status: "allowed",
  unifiedWindows: { seven_day: { utilization, resetsAt } },
});
const fiveHourOnly = () => ({ status: "allowed", unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: Date.now() / 1000 + 3600 } } });
const account = (name: string) => listAccounts().find((a) => a.name === name)!;

// 1. G-H2: no positive login cache; a metadata-only credential file is not a login.
test("a sign-out takes effect on the very next pick", async () => {
  const directory = await setup();
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  // S-L1: one explicit now, so a slow runner can't let a 5 s cache expire between picks.
  const now = Date.now();
  expect(pickAccount(now)?.name).toBe("default");
  rmSync(join(directory, "base", ".credentials.json"));
  expect(pickAccount(now)?.name).toBe("work");
});

test("a credential file with only OAuth metadata is not promoted", async () => {
  await setup(JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 86_400_000 } }));
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
});

// S-H1: what the credential reader calls failed (refreshToken "") is never promoted.
test("an expired access token with an empty refresh token is not promoted", async () => {
  await setup(JSON.stringify({ claudeAiOauth: { accessToken: "expired", refreshToken: "", expiresAt: Date.now() - 3_600_000 } }));
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
});

test("a login file with only a refresh token is still promoted", async () => {
  await setup(JSON.stringify({ claudeAiOauth: { refreshToken: "r" } }));
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("default");
});

// 2. The 'available' hand-back waits out the dwell like any other move.
test("an on/off rate limit can't flip back inside the dwell", () => {
  const T0 = Date.UTC(2026, 11, 6, 1, 0);
  const fresh = (name: string, u: number, canLead = true): Part => ({ name, canLead, min: u, max: u, hasReading: true });
  const state: OrderState = { lead: "default", base: "work", since: T0, reason: "unavailable", from: "work" };
  expect(decideLead([fresh("work", 50), fresh("default", 17)], state, T0 + 60_000)).toEqual({ lead: "default" });
  expect(decideLead([fresh("work", 50), fresh("default", 17)], state, T0 + MIN_DWELL_MS - 1)).toEqual({ lead: "default" });
  const back = decideLead([fresh("work", 50), fresh("default", 17)], state, T0 + MIN_DWELL_MS);
  expect(back.lead).toBe("work");
  expect(back.flip).toMatchObject({ from: "default", to: "work", reason: "available" });
});

// 3. Partial reports never erase a known weekly reading.
test("a partial report after the reset keeps the 0", async () => {
  await setup();
  const now = Date.now();
  observeRateLimit(account("work"), week(0.9, now / 1000 - 60), now - 1000);
  expect(weeklyRange("work", now)).toEqual({ min: 0, max: 0, hasReading: true });
  observeRateLimit(account("work"), fiveHourOnly() as any, now);
  expect(weeklyRange("work", now)).toEqual({ min: 0, max: 0, hasReading: true });
});

test("a seven_day entry with no utilization never replaces a full reading", async () => {
  await setup();
  const now = Date.now();
  observeRateLimit(account("work"), week(0.95), now - 1000);
  observeRateLimit(account("work"), { status: "allowed", unifiedWindows: { seven_day: { resetsAt: now / 1000 + 86_400 } } } as any, now);
  expect(weeklyRange("work", now)).toEqual({ min: 95, max: 95, hasReading: true });
});

// S-M1: a reset-only report for the same window still informs the cap.
test("a reset time without utilization updates the same window, so the last-day cap applies", async () => {
  await setup();
  process.env.CLAUDE_ACCOUNT_WEEKLY_CAP = "default=80";
  process.env.CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY = "default=95";
  const now = Date.now();
  // A probe reading with no reset time, then a stream event with only the reset.
  observeRateLimit(account("default"), { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.85 } } }, now - 1000);
  expect(effectiveWeeklyCap("default", now)).toBe(80);
  observeRateLimit(account("default"), { status: "allowed", unifiedWindows: { seven_day: { resetsAt: now / 1000 + 7200 } } } as any, now);
  expect(effectiveWeeklyCap("default", now)).toBe(95);
  expect(isUnavailable(account("default"), now)).toBe(false);
  expect(weeklyRange("default", now)).toEqual({ min: 85, max: 85, hasReading: true });
  observeRateLimit(account("work"), week(0.97), now);
  expect(pickAccount(now)?.name).toBe("default");
});

test("a new window's reset time never pairs with the old window's percentage", async () => {
  await setup();
  const now = Date.now();
  observeRateLimit(account("work"), week(0.9, now / 1000 - 60), now - 1000);
  observeRateLimit(account("work"), { status: "allowed", unifiedWindows: { seven_day: { resetsAt: now / 1000 + 7 * 86_400 } } } as any, now);
  expect(weeklyRange("work", now)).toEqual({ min: 0, max: 0, hasReading: true });
});

// 4. Test gaps from review round 2.
test("a flip appends to a full queue: no count cap and no age filter on enqueue", async () => {
  await setup();
  const now = Date.now();
  const queued = Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, at: now - (i < 5 ? 30 * 3_600_000 : (20 - i) * 1000), text: `flip ${i}` }));
  await mkdir(process.env.PROXY_STATE_DIR!, { recursive: true });
  await writeFile(join(process.env.PROXY_STATE_DIR!, "account-order.json"), JSON.stringify({ notices: queued }));
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("default");
  const notices = orderNotices();
  expect(notices).toHaveLength(21);
  expect(notices.slice(0, 20).map((n) => n.id)).toEqual(queued.map((n) => n.id));
});

test("the weekly reading's age survives a restart", async () => {
  await setup();
  const now = Date.now();
  observeRateLimit(account("work"), week(0.95), now - USAGE_FRESH_MS - 60_000);
  observeRateLimit(account("work"), fiveHourOnly() as any, now);
  expect(weeklyRange("work", now)).toEqual({ min: 95, max: 100, hasReading: true });
  resetAccountState(); // a restart: only account-usage.json remains
  expect(weeklyRange("work", now)).toEqual({ min: 95, max: 100, hasReading: true });
});
