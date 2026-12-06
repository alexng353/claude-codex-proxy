import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountStatus, listAccounts, observeRateLimit, pickAccount, resetAccountState, weeklyRange } from "../src/accounts";
import { sendTodayNotice } from "../src/auth-health";
import { applyProbe } from "../src/usage-probe";
import {
  decideLead,
  flushOrderNotices,
  HIGH_MARGIN_POINTS,
  HYSTERESIS_POINTS,
  MIN_DWELL_MS,
  orderNotices,
  readOrderState,
  USAGE_FRESH_MS,
  writeOrderState,
  type OrderState,
  type Part,
} from "../src/account-order";

const keys = ["CLAUDE_ACCOUNT_ORDER", "CLAUDE_ACCOUNT_WEEKLY_CAP", "CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY", "CLAUDE_ACCOUNT_AUTO_ORDER", "PROXY_STATE_DIR", "CLAUDE_CONFIG_DIR", "TODAY_DAEMON_BIN", "TODAY_WARNING_SSH", "PATH"];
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
const fresh = (name: string, u: number, canLead = true): Part => ({ name, canLead, min: u, max: u, hasReading: true });
const stale = (name: string, u: number): Part => ({ name, canLead: true, min: u, max: 100, hasReading: true });
const none = (name: string): Part => ({ name, canLead: true, min: 0, max: 100, hasReading: false });
const settled = (lead: string, base = "work"): OrderState => ({ lead, base, since: T0 - 4 * HOUR, reason: "threshold" });

// --- The rule (pure) --------------------------------------------------------

test("below the threshold the configured base stays first, even when another is lower", () => {
  const d = decideLead([fresh("work", 89.9), fresh("default", 10)], {}, T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toBeUndefined();
});

test("at 90% the lower account goes first, and the flip says why", () => {
  const d = decideLead([fresh("work", 90), fresh("default", 17)], {}, T0);
  expect(d.lead).toBe("default");
  expect(d.flip).toMatchObject({ from: "work", to: "default", reason: "threshold" });
});

// P-H1 / lane (a): no 5-point band on the threshold flip.
test("the threshold flip needs only the 1-point margin: 92/89 and 90/89 flip, 90/89.5 does not", () => {
  expect(HIGH_MARGIN_POINTS).toBe(1);
  expect(decideLead([fresh("work", 92), fresh("default", 89)], {}, T0).lead).toBe("default");
  expect(decideLead([fresh("work", 90), fresh("default", 89)], {}, T0).lead).toBe("default");
  expect(decideLead([fresh("work", 90), fresh("default", 89.5)], {}, T0).lead).toBe("work");
});

test("when both are high the lower one is used", () => {
  expect(decideLead([fresh("work", 94), fresh("default", 92)], {}, T0).lead).toBe("default");
  const d = decideLead([fresh("work", 91), fresh("default", 98)], settled("default"), T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toMatchObject({ from: "default", to: "work", reason: "lower" });
  // Within the margin: no change.
  expect(decideLead([fresh("work", 91.5), fresh("default", 92)], settled("default"), T0).lead).toBe("default");
});

test("returning below the threshold needs the full 5-point band", () => {
  expect(HYSTERESIS_POINTS).toBe(5);
  expect(decideLead([fresh("work", 13), fresh("default", 17)], settled("default"), T0).lead).toBe("default");
  const d = decideLead([fresh("work", 12), fresh("default", 17)], settled("default"), T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toMatchObject({ from: "default", to: "work", reason: "lower" });
});

test("a usage-driven move waits out the dwell after the last flip", () => {
  const state = { ...settled("default"), since: T0 - MIN_DWELL_MS + 60_000 };
  expect(decideLead([fresh("work", 0), fresh("default", 17)], state, T0).lead).toBe("default");
  expect(decideLead([fresh("work", 0), fresh("default", 17)], state, T0 + 60_000).lead).toBe("work");
});

// P-M1 / lane (b): a stale reading is a lower bound until its reset.
test("a stale 95% on work does not take the lead back from a fresh default", () => {
  expect(decideLead([stale("work", 95), fresh("default", 17)], settled("default"), T0)).toEqual({ lead: "default" });
});

test("a stale high base still flips to a fresh lower account", () => {
  expect(decideLead([stale("work", 95), fresh("default", 17)], {}, T0).lead).toBe("default");
});

test("a stale or unread challenger never takes over", () => {
  expect(decideLead([fresh("work", 95), stale("default", 20)], {}, T0).lead).toBe("work");
  expect(decideLead([fresh("work", 95), none("default")], {}, T0).lead).toBe("work");
});

test("only a lead with no reading in its window falls back to the configured order", () => {
  const d = decideLead([fresh("work", 95), none("default")], { ...settled("default"), since: T0 - 1000 }, T0);
  expect(d.lead).toBe("work");
  expect(d.flip).toMatchObject({ from: "default", to: "work", reason: "unknown" });
  // The base itself unread: it stays first.
  expect(decideLead([none("work"), fresh("default", 5)], {}, T0)).toEqual({ lead: "work" });
});

// P-H2: never promote an account whose login is not verifiably present.
test("an account that can't lead is never promoted", () => {
  expect(decideLead([fresh("work", 95), fresh("default", 17, false)], {}, T0)).toEqual({ lead: "work" });
});

test("a lead that can't serve is replaced at once, ignoring the dwell", () => {
  const d = decideLead([fresh("work", 95), fresh("default", 30, false), fresh("martin", 30)], { ...settled("default"), since: T0 - 1000 }, T0);
  expect(d.lead).toBe("martin");
  expect(d.flip).toMatchObject({ from: "default", to: "martin", reason: "unavailable" });
});

// P-M2: decide against the configured base, not the first eligible account.
test("benching the base is a real flip with a notice, and coming back is one too", () => {
  const away = decideLead([fresh("work", 50, false), fresh("default", 17)], {}, T0);
  expect(away.lead).toBe("default");
  expect(away.flip).toMatchObject({ from: "work", to: "default", reason: "unavailable" });
  const state: OrderState = { lead: "default", base: "work", since: T0, reason: "unavailable", from: "work" };
  // Still benched: stays.
  expect(decideLead([fresh("work", 50, false), fresh("default", 17)], state, T0 + 60_000)).toEqual({ lead: "default" });
  // Back: inside the dwell it waits (followup item 2), then returns as its own flip.
  expect(decideLead([fresh("work", 50), fresh("default", 17)], state, T0 + 60_000)).toEqual({ lead: "default" });
  const back = decideLead([fresh("work", 50), fresh("default", 17)], state, T0 + MIN_DWELL_MS);
  expect(back.lead).toBe("work");
  expect(back.flip).toMatchObject({ from: "default", to: "work", reason: "available" });
});

test("two slots with different base orders agree on a flipped lead and never flip back and forth", () => {
  const state = settled("default");
  expect(decideLead([fresh("work", 95), fresh("default", 17)], state, T0)).toEqual({ lead: "default" });
  expect(decideLead([fresh("default", 17), fresh("work", 95)], state, T0)).toEqual({ lead: "default" });
});

test("an order edit while not flipped follows the new base, with no flip", () => {
  const state: OrderState = { lead: "work", base: "work", since: T0 - 4 * HOUR, reason: "lower" };
  expect(decideLead([fresh("default", 40), fresh("work", 30)], state, T0)).toEqual({ lead: "default" });
});

test("nothing in the auto order can lead: no lead", () => {
  expect(decideLead([fresh("work", 10, false), fresh("default", 10, false)], {}, T0).lead).toBeUndefined();
});

test("readings jittering around the threshold flip at most once", () => {
  let state: OrderState = {};
  let flips = 0;
  let now = T0;
  const series: [number, number][] = [[89, 88], [89.5, 89], [89, 88.5], [90, 89.5], [90, 80], [90, 86], [91, 88], [91, 89], [92, 90], [92, 91], [92, 91.5]];
  for (const [work, other] of series) {
    const d = decideLead([fresh("work", work), fresh("default", other)], state, now);
    if (d.flip) { flips++; state = { lead: d.lead, base: "work", since: now, reason: d.flip.reason }; }
    now += 12 * 60_000;
  }
  expect(flips).toBe(1);
  expect(state.lead).toBe("default");
});

// --- Wired into pickAccount -------------------------------------------------

const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 365 * 86_400_000 } });

async function setup(names = ["work"], { defaultLogin = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "claude-codex-proxy-auto-order-"));
  for (const name of names) {
    const dir = join(directory, "state", "accounts", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".credentials.json"), LOGIN);
  }
  await mkdir(join(directory, "base"), { recursive: true });
  if (defaultLogin) await writeFile(join(directory, "base", ".credentials.json"), LOGIN);
  process.env.PROXY_STATE_DIR = join(directory, "state");
  process.env.CLAUDE_CONFIG_DIR = join(directory, "base");
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
  return directory;
}

const week = (utilization: number, resetsAt = Date.now() / 1000 + 86_400) => ({
  status: "allowed",
  unifiedWindows: { seven_day: { utilization, resetsAt } },
});
const account = (name: string) => listAccounts().find((a) => a.name === name)!;
const orderFile = () => join(process.env.PROXY_STATE_DIR!, "account-order.json");

test("pickAccount flips new unpinned turns at 90% with exactly one notice, stamped with the flip time", async () => {
  await setup();
  observeRateLimit(account("work"), week(0.5));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
  observeRateLimit(account("work"), week(0.9));
  for (let i = 0; i < 5; i++) expect(pickAccount()?.name).toBe("default");
  const notices = orderNotices();
  expect(notices).toHaveLength(1);
  expect(notices[0].text).toContain("instead of work");
  expect(notices[0].text).toContain(new Date(notices[0].at).toISOString().slice(0, 16));
  expect(readOrderState()).toMatchObject({ lead: "default", base: "work", reason: "threshold" });
});

test("CLAUDE_ACCOUNT_AUTO_ORDER=off keeps the configured order", async () => {
  await setup();
  process.env.CLAUDE_ACCOUNT_AUTO_ORDER = "off";
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.1));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
});

test("weeklyRange: fresh is exact, stale is a lower bound, past reset is 0, none is 0..100", async () => {
  await setup();
  const now = Date.now();
  expect(weeklyRange("work", now)).toEqual({ min: 0, max: 100, hasReading: false });
  observeRateLimit(account("work"), week(0.95), now - USAGE_FRESH_MS - 60_000);
  expect(weeklyRange("work", now)).toEqual({ min: 95, max: 100, hasReading: true });
  observeRateLimit(account("work"), week(0.4), now);
  expect(weeklyRange("work", now)).toEqual({ min: 40, max: 40, hasReading: true });
  observeRateLimit(account("work"), week(0.9, now / 1000 - 60), now);
  expect(weeklyRange("work", now)).toEqual({ min: 0, max: 0, hasReading: true });
});

test("a stale work reading at 95% keeps default first (P-M1)", async () => {
  await setup();
  const now = Date.now();
  writeOrderState({ lead: "default", base: "work", since: now - 2 * HOUR, reason: "threshold" });
  observeRateLimit(account("work"), week(0.95), now - USAGE_FRESH_MS - 60_000);
  observeRateLimit(account("default"), week(0.17), now);
  expect(pickAccount(now)?.name).toBe("default");
  expect(orderNotices()).toEqual([]);
});

// P-M5: fails if a reset window reads as unknown instead of 0%.
test("a weekly window past its reset counts as 0%, so the base comes back as a 'lower' flip", async () => {
  await setup();
  const now = Date.now();
  writeOrderState({ lead: "default", base: "work", since: now - 2 * HOUR, reason: "threshold" });
  observeRateLimit(account("work"), week(0.9, now / 1000 - 60), now);
  observeRateLimit(account("default"), week(0.17), now);
  expect(pickAccount(now)?.name).toBe("work");
  expect(readOrderState()).toMatchObject({ lead: "work", reason: "lower" });
  expect(orderNotices()).toHaveLength(1);
});

test("a partial rate-limit report keeps the last known weekly reading and its age", async () => {
  await setup();
  const now = Date.now();
  observeRateLimit(account("work"), week(0.95), now - USAGE_FRESH_MS - 60_000);
  observeRateLimit(account("work"), { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: now / 1000 + 3600 } } } as any, now);
  expect(weeklyRange("work", now)).toEqual({ min: 95, max: 100, hasReading: true });
  observeRateLimit(account("default"), week(0.17), now);
  expect(pickAccount(now)?.name).toBe("default");
});

// P-H3: only accounts named in CLAUDE_ACCOUNT_ORDER take part.
test("an account not named in the order is never promoted", async () => {
  await setup(["work", "martin"]);
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.2));
  observeRateLimit(account("martin"), week(0.1));
  expect(listAccounts().map((a) => a.name)).toEqual(["work", "default", "martin"]);
  expect(pickAccount()?.name).toBe("default");
});

test("caps still bench an account, and an unlisted one is not promoted past the base", async () => {
  await setup(["work", "martin"]);
  process.env.CLAUDE_ACCOUNT_WEEKLY_CAP = "default=80";
  observeRateLimit(account("work"), week(0.92));
  observeRateLimit(account("default"), week(0.81));
  observeRateLimit(account("martin"), week(0.1));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
});

// P-H2: the default account's real login state, not isDefault.
test("a signed-out default is never promoted over a working base", async () => {
  await setup(["work"], { defaultLogin: false });
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("work");
  expect(orderNotices()).toEqual([]);
});

test("/accounts peeks at the lead without recording a flip or a notice", async () => {
  await setup();
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(accountStatus().find((a) => a.active)?.name).toBe("default");
  expect(orderNotices()).toEqual([]);
  expect(readOrderState().lead).toBeUndefined();
  pickAccount();
  expect(orderNotices()).toHaveLength(1);
});

test("a usage probe never records a flip itself", async () => {
  await setup();
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  const started = Date.now() + 1;
  expect(applyProbe(account("default"), { seven_day: { usedPercent: 18, resetsAt: new Date(Date.now() + 86_400_000).toISOString() } }, started)).toBe(true);
  expect(orderNotices()).toEqual([]);
  expect(readOrderState().lead).toBeUndefined();
});

// P-M3: lock or write failure returns the last recorded lead.
test("while another process holds the order lock, the turn keeps the recorded lead and nothing is lost", async () => {
  await setup();
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  await mkdir(process.env.PROXY_STATE_DIR!, { recursive: true });
  // flock(1) hands the lock to its child: let it run out rather than kill it.
  const holder = Bun.spawn(["flock", `${orderFile()}.lock`, "sleep", "1"]);
  await Bun.sleep(300);
  try {
    const started = Date.now();
    expect(pickAccount()?.name).toBe("work");
    expect(Date.now() - started).toBeLessThan(500); // no wait on the request path
    expect(orderNotices()).toEqual([]);
  } finally {
    await holder.exited;
  }
  expect(pickAccount()?.name).toBe("default");
  expect(orderNotices()).toHaveLength(1);
});

test("a malformed order file is moved aside, never silently overwritten", async () => {
  await setup();
  await mkdir(process.env.PROXY_STATE_DIR!, { recursive: true });
  await writeFile(orderFile(), "{\"notices\": [ not json");
  observeRateLimit(account("work"), week(0.95));
  observeRateLimit(account("default"), week(0.17));
  expect(pickAccount()?.name).toBe("default");
  const aside = readdirSync(process.env.PROXY_STATE_DIR!).filter((name) => name.startsWith("account-order.json.bad-"));
  expect(aside).toHaveLength(1);
  expect(readFileSync(join(process.env.PROXY_STATE_DIR!, aside[0]), "utf8")).toBe("{\"notices\": [ not json");
  expect(orderNotices()).toHaveLength(1);
});

// P-M4: never drop a notice without a delivery attempt.
async function queue(notices: { id: string; at: number; text: string; attempts?: number }[]) {
  await mkdir(process.env.PROXY_STATE_DIR!, { recursive: true });
  await writeFile(orderFile(), JSON.stringify({ notices }));
}

test("an old notice gets a delivery attempt before it can be dropped", async () => {
  await setup();
  await queue([{ id: "old", at: Date.now() - 30 * HOUR, text: "old flip" }]);
  const tried: string[] = [];
  await flushOrderNotices(async (_text, id) => { tried.push(id); return false; });
  expect(tried).toEqual(["claude-codex-proxy-order-old"]);
  expect(orderNotices()).toHaveLength(1);
  await flushOrderNotices(async (_text, id) => { tried.push(id); return false; });
  expect(orderNotices()).toEqual([]); // attempted and past a day: dropped (and logged)
});

test("many queued notices are all kept, and sent oldest first, stopping at a failure", async () => {
  await setup();
  await queue(Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, at: Date.now() - (25 - i) * 1000, text: `flip ${i}` })));
  expect(orderNotices()).toHaveLength(25);
  const sent: string[] = [];
  await flushOrderNotices(async (text) => { if (text === "flip 3") return false; sent.push(text); return true; });
  expect(sent).toEqual(["flip 0", "flip 1", "flip 2"]);
  expect(orderNotices()).toHaveLength(22);
});

// P-M6: the key must not change between attempts.
test("a retried notice uses the same key as the failed attempt", async () => {
  await setup();
  observeRateLimit(account("default"), week(0.17));
  observeRateLimit(account("work"), week(0.95));
  pickAccount();
  const keysSeen: string[] = [];
  await flushOrderNotices(async (_text, id) => { keysSeen.push(id); return false; });
  await flushOrderNotices(async (_text, id) => { keysSeen.push(id); return true; });
  await flushOrderNotices(async (_text, id) => { keysSeen.push(id); return true; });
  expect(keysSeen).toHaveLength(2);
  expect(keysSeen[0]).toMatch(/^claude-codex-proxy-order-[\w-]+$/);
  expect(keysSeen[1]).toBe(keysSeen[0]);
  expect(orderNotices()).toEqual([]);
});

test("the Today sender passes the key locally, and refuses a key unsafe for ssh", async () => {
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

test("the ssh fallback carries the same key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "claude-codex-proxy-notice-ssh-"));
  const daemon = join(directory, "today-daemon");
  const ssh = join(directory, "ssh");
  await writeFile(daemon, "#!/bin/sh\ncat >/dev/null\necho 'today-daemon send: this daemon has no Today thread' >&2\nexit 1\n", { mode: 0o700 });
  await writeFile(ssh, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' "$@" > '${directory}/ssh-args'\nexit 0\n`, { mode: 0o700 });
  process.env.TODAY_DAEMON_BIN = daemon;
  process.env.TODAY_WARNING_SSH = "forge";
  process.env.PATH = `${directory}:${process.env.PATH}`;
  expect(await sendTodayNotice("flip", "claude-codex-proxy-order-abc_1")).toBe(true);
  expect(existsSync(join(directory, "ssh-args"))).toBe(true);
  const remote = readFileSync(join(directory, "ssh-args"), "utf8").trim().split("\n").pop()!;
  expect(remote).toContain("--from claude-codex-proxy --client-message-id claude-codex-proxy-order-abc_1 today -");
});
