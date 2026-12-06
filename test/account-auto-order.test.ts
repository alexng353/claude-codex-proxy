import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAccounts, observeRateLimit, pickAccount, resetAccountState } from "../src/accounts";
import { sendTodayNotice } from "../src/auth-health";
import {
  decideLead,
  flushOrderNotices,
  HYSTERESIS_POINTS,
  MIN_DWELL_MS,
  orderNotices,
  readOrderState,
  USAGE_FRESH_MS,
  writeOrderState,
} from "../src/account-order";

const keys = ["CLAUDE_ACCOUNT_ORDER", "CLAUDE_ACCOUNT_WEEKLY_CAP", "CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY", "CLAUDE_ACCOUNT_AUTO_ORDER", "PROXY_STATE_DIR", "CLAUDE_CONFIG_DIR"];
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetAccountState();
});

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 6, 1, 0);
const c = (name: string, weeklyPercent?: number) => ({ name, weeklyPercent });

// --- The rule itself (pure) -------------------------------------------------

test("below the threshold the configured first account stays first, even when another is lower", () => {
  const d = decideLead([c("work", 89.9), c("default", 10)], {}, T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toBeUndefined();
});

test("at 90% the lower account goes first, and the flip says why", () => {
  const d = decideLead([c("work", 90), c("default", 17)], {}, T0);
  expect(d.lead).toBe("default");
  expect(d.flip).toMatchObject({ from: "work", to: "default", reason: "threshold" });
});

test("a lower account within the hysteresis band does not take over", () => {
  const d = decideLead([c("work", 92), c("default", 92 - HYSTERESIS_POINTS + 1)], {}, T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toBeUndefined();
});

test("when both are high the lower one is used", () => {
  expect(decideLead([c("work", 99), c("default", 91)], {}, T0).lead).toBe("default");
  // Flipped to default earlier; default climbed past work: work is lower again.
  const d = decideLead([c("work", 92), c("default", 98)], { lead: "default", since: T0 - 2 * HOUR }, T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toMatchObject({ from: "default", to: "work", reason: "lower" });
});

test("after flipping, it flips back once a reset makes the base account lower", () => {
  const state = { lead: "default", since: T0 - 4 * HOUR };
  // Work still high: stay on default.
  expect(decideLead([c("work", 90), c("default", 17)], state, T0).lead).toBe("default");
  // Work reset to 0: back to the configured order.
  const d = decideLead([c("work", 0), c("default", 17)], state, T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toMatchObject({ from: "default", to: "work", reason: "lower" });
});

test("flipping back needs the full hysteresis band", () => {
  const state = { lead: "default", since: T0 - 4 * HOUR };
  expect(decideLead([c("work", 17 - HYSTERESIS_POINTS + 1), c("default", 17)], state, T0).lead).toBe("default");
  expect(decideLead([c("work", 17 - HYSTERESIS_POINTS), c("default", 17)], state, T0).lead).toBe("work");
});

test("a usage-driven flip waits out the minimum dwell after the last one", () => {
  const state = { lead: "default", since: T0 - MIN_DWELL_MS + 60_000 };
  expect(decideLead([c("work", 0), c("default", 17)], state, T0).lead).toBe("default");
  expect(decideLead([c("work", 0), c("default", 17)], state, T0 + 60_000).lead).toBe("work");
});

test("unknown or stale usage on the first account means the configured order", () => {
  const d = decideLead([c("work", undefined), c("default", 5)], { lead: "default", since: T0 - 1000 }, T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toMatchObject({ from: "default", to: "work", reason: "unknown" });
  // Never-flipped and unknown: nothing to report.
  expect(decideLead([c("work", undefined), c("default", 5)], {}, T0)).toEqual({ lead: "work" });
});

test("an account with unknown usage is never chosen to go first", () => {
  expect(decideLead([c("work", 95), c("default", undefined)], {}, T0).lead).toBe("work");
  expect(decideLead([c("work", 95), c("martin", undefined), c("default", 20)], {}, T0).lead).toBe("default");
});

test("a lead that became unavailable is replaced at once, ignoring the dwell", () => {
  const d = decideLead([c("work", 95), c("martin", 30)], { lead: "default", since: T0 - 1000 }, T0);
  expect(d.lead).toBe("martin");
  expect(d.flip).toMatchObject({ from: "default", to: "martin", reason: "unavailable" });
});

test("readings jittering around the threshold flip at most once", () => {
  let state: { lead?: string; since?: number } = {};
  let flips = 0;
  let now = T0;
  const series: [number, number][] = [[89, 86], [90, 86], [89.5, 86.5], [91, 87], [90, 88], [91, 88.5], [92, 89], [91, 88]];
  for (const [work, other] of series) {
    const d = decideLead([c("work", work), c("default", other)], state, now);
    if (d.flip) { flips++; state = { lead: d.lead, since: now }; }
    now += 12 * 60_000; // one usage probe
  }
  expect(flips).toBe(0); // default never gets 5 points below work
  for (const [work, other] of [[90, 80], [90, 86], [90, 84], [90, 86], [90, 85.5]] as [number, number][]) {
    const d = decideLead([c("work", work), c("default", other)], state, now);
    if (d.flip) { flips++; state = { lead: d.lead, since: now }; }
    now += 12 * 60_000;
  }
  expect(flips).toBe(1);
  expect(state.lead).toBe("default");
});

// --- Wired into pickAccount -------------------------------------------------

async function setup(names = ["work"]) {
  const directory = await mkdtemp(join(tmpdir(), "claude-codex-proxy-auto-order-"));
  for (const name of names) {
    const dir = join(directory, "state", "accounts", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".credentials.json"), "{}");
  }
  process.env.PROXY_STATE_DIR = join(directory, "state");
  process.env.CLAUDE_CONFIG_DIR = join(directory, "base");
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
}

const week = (utilization: number, resetsAt = Date.now() / 1000 + 86_400) => ({
  status: "allowed",
  unifiedWindows: { seven_day: { utilization, resetsAt } },
});
const account = (name: string) => listAccounts().find((a) => a.name === name)!;

test("pickAccount flips unpinned turns to the lower account at 90%, with exactly one notice", async () => {
  await setup();
  observeRateLimit(account("work"), week(0.5));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
  observeRateLimit(account("work"), week(0.9));
  for (let i = 0; i < 5; i++) expect(pickAccount()?.name).toBe("default");
  const notices = orderNotices();
  expect(notices).toHaveLength(1);
  expect(notices[0].text).toContain("work");
  expect(notices[0].text).toContain("default");
  expect(notices[0].text).toContain("90");
  expect(readOrderState().lead).toBe("default");
});

test("CLAUDE_ACCOUNT_AUTO_ORDER=off keeps the configured order", async () => {
  await setup();
  process.env.CLAUDE_ACCOUNT_AUTO_ORDER = "off";
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.1));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
});

test("a stale reading counts as unknown: the configured order", async () => {
  await setup();
  observeRateLimit(account("work"), week(0.95), Date.now() - USAGE_FRESH_MS - 60_000);
  observeRateLimit(account("default"), week(0.1));
  expect(pickAccount()?.name).toBe("work");
});

test("a weekly window that has reset counts as 0%, so the base account comes back", async () => {
  await setup();
  const now = Date.now();
  writeOrderState({ lead: "default", since: now - 2 * HOUR });
  observeRateLimit(account("work"), week(0.9, now / 1000 - 60)); // reset a minute ago
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount(now)?.name).toBe("work");
  expect(orderNotices()).toHaveLength(1);
});

test("caps still bench an account: the auto order never picks one over its cap", async () => {
  await setup(["work", "martin"]);
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default,martin";
  process.env.CLAUDE_ACCOUNT_WEEKLY_CAP = "default=80";
  observeRateLimit(account("work"), week(0.92));
  observeRateLimit(account("default"), week(0.81));
  observeRateLimit(account("martin"), week(0.85));
  expect(pickAccount()?.name).toBe("martin");
});

test("notices are sent once each, keyed, and kept for retry when sending fails", async () => {
  await setup();
  observeRateLimit(account("default"), week(0.17));
  observeRateLimit(account("work"), week(0.95));
  pickAccount();
  expect(orderNotices()).toHaveLength(1);
  const sent: [string, string][] = [];
  await flushOrderNotices(async () => false);
  expect(orderNotices()).toHaveLength(1);
  await flushOrderNotices(async (text, id) => { sent.push([text, id]); return true; });
  await flushOrderNotices(async (text, id) => { sent.push([text, id]); return true; });
  expect(sent).toHaveLength(1);
  expect(sent[0][1]).toMatch(/^claude-codex-proxy-order-[\w-]+$/);
  expect(orderNotices()).toEqual([]);
});

test("an edit to CLAUDE_ACCOUNT_ORDER starts over from the new base, quietly", async () => {
  await setup();
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("default");
  expect(orderNotices()).toHaveLength(1);
  // Bubble moves default first by hand, then back to work first (05:15 revert job).
  process.env.CLAUDE_ACCOUNT_ORDER = "default,work";
  expect(pickAccount()?.name).toBe("default");
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
  // Work is still at 95%: the rule flips again, and says so once.
  expect(pickAccount()?.name).toBe("default");
  expect(pickAccount()?.name).toBe("default");
  expect(orderNotices()).toHaveLength(2);
});

test("the Today sender passes the notice key, and refuses a key unsafe for the ssh fallback", async () => {
  const spawn = Bun.spawn;
  const calls: string[][] = [];
  (Bun as any).spawn = (args: string[]) => {
    calls.push(args);
    return { exited: Promise.resolve(0), kill() {} };
  };
  try {
    expect(await sendTodayNotice("flip", "claude-codex-proxy-order-abc_1")).toBe(true);
    expect(calls[0].slice(-6)).toEqual(["--from", "claude-codex-proxy", "--client-message-id", "claude-codex-proxy-order-abc_1", "today", "-"]);
    expect(await sendTodayNotice("flip", "x; rm -rf ~")).toBe(false);
    expect(calls).toHaveLength(1);
  } finally {
    Bun.spawn = spawn;
  }
});
