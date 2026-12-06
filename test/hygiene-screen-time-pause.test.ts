/**
 * Bubble's pause of every Cairn Screen Time lock (Alex, 01:09 MST Dec 6: "I want to disable
 * the screen time locks we've set up in cairn. It's too much change ... all at once.").
 * While paused nothing bedtime or adult-filter costs a bypass or a debt, and no switch can be
 * turned back on from here. The hygiene photo gate is unchanged.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setAuthenticator } from "../src/hygiene-api";
import { emptyState } from "../src/hygiene";
import { flushWakes, loadState, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import { callHygieneTool, setHygieneFetcher, ROUTES, HYGIENE_TOOL_NAMES } from "../src/hygiene-mcp";
import { BUBBLE_ENGINE, fakeTodayDb } from "./today-db";

const OTHER_CHAT = "01a22444-f531-7490-b7bd-978a7062e4c0";
// 09:05 Vancouver: with the gate started a day earlier, the morning photos lock it.
const START = Date.parse("2026-11-24T17:05:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
let clock = START;
let dir: string;
let saved: Record<string, string | undefined>;
let wakes: Array<{ id: string; thread: string; text: string }>;
beforeEach(() => {
  saved = Object.fromEntries(["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "PROXY_STATE_DIR", "PROXY_API_KEY", "TODAY_DB_PATH"].map(k => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "screen-time-pause-test-"));
  fakeTodayDb(dir);
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.PROXY_API_KEY = "local-test-key";
  delete process.env.HYGIENE_GATE_REMOTE;
  clock = START;
  wakes = [];
  resetGateCache();
  setGateDeps({ now: () => clock, bypassWords: () => "apple birch cloud", wake: async w => { wakes.push(w); return "sent"; } });
  writeFileSync(process.env.HYGIENE_GATE_STATE, JSON.stringify(emptyState(iso(START + 86400_000))));
  setAuthenticator(async token => token === "phone" ? { id: "phone", name: "phone", role: "phone" } : null);
  setHygieneFetcher(async (route, body) => {
    const r = ROUTES[route];
    const reply = await http(r.path, body, "local-test-key", false, r.method);
    return { status: reply.code, body: reply.body };
  });
});
afterEach(async () => {
  await flushWakes();
  setAuthenticator();
  setHygieneFetcher();
  setGateDeps({});
  resetGateCache();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  rmSync(dir, { recursive: true, force: true });
});
async function http(path: string, body?: unknown, token = "phone", forwarded = true, method = "POST") {
  const r = await handleRequest(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(forwarded ? { "x-forwarded-for": "100.64.1.1" } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  }), "127.0.0.1");
  return { code: r.status, body: await r.json() as any };
}
const api = (path: string, body?: unknown) => http(`/hygiene/api/v1${path}`, body);
const local = (path: string, body?: unknown) => http(path, body, "local-test-key", false);
const status = async () => (await http("/hygiene/api/v1/status", undefined, "phone", true, "GET")).body;
const pause = (paused: boolean, meta: unknown = { threadId: BUBBLE_ENGINE }, reason = "Alex: too much change at once") =>
  callHygieneTool("screen_time_pause", { paused, reason }, meta);
const bubbleSet = (field: string, value: unknown) =>
  callHygieneTool("screen_time_set", { field, value, reason: "Alex asked in chat" }, { threadId: BUBBLE_ENGINE });
const nothingCounted = () => {
  const s = loadState();
  expect(s.bypass.count).toBe(0);
  expect(s.bypass.history).toEqual([]);
  expect(s.debts).toEqual([]);
};

test("only Bubble pauses and lifts the locks, with a reason; the pause is saved and logged", async () => {
  expect(HYGIENE_TOOL_NAMES).toContain("screen_time_pause");
  expect((await pause(true, { threadId: OTHER_CHAT })).isError).toBe(true);
  expect((await pause(true, null)).isError).toBe(true);
  expect((await pause(true, { threadId: BUBBLE_ENGINE }, " ")).isError).toBe(true);
  expect((await local("/hygiene/screen-time/pause", { paused: true, reason: "x", by: `chat:${OTHER_CHAT}` })).code).toBe(403);
  expect((await http("/hygiene/screen-time/pause", { paused: true, reason: "x", by: `chat:${BUBBLE_ENGINE}` }, "local-test-key", true)).code).toBe(403);
  expect((await local("/hygiene/screen-time/pause", { paused: "yes", reason: "x", by: `chat:${BUBBLE_ENGINE}` })).code).toBe(400);
  expect(loadState().screenTimePause).toBeUndefined();

  const on = await pause(true);
  expect(on.isError).toBe(false);
  expect(on.text).toContain("paused");
  resetGateCache();
  expect(loadState().screenTimePause).toMatchObject({
    paused: true, at: iso(START), by: `chat:${BUBBLE_ENGINE}`, reason: "Alex: too much change at once",
    history: [{ paused: true, at: iso(START), by: `chat:${BUBBLE_ENGINE}`, reason: "Alex: too much change at once" }],
  });
  // Repeating it changes nothing.
  clock += MIN;
  expect((await pause(true)).isError).toBe(false);
  expect(loadState().screenTimePause!.history).toHaveLength(1);
  expect(loadState().screenTimePause!.at).toBe(iso(START));
  const view = await callHygieneTool("screen_time_lock_status", {}, { threadId: BUBBLE_ENGINE });
  expect(view.text).toContain(`Locks paused since ${iso(START)}`);
  expect(view.text).toContain("too much change at once");
  const log = readFileSync(join(dir, "hygiene-mcp.jsonl"), "utf8");
  expect(log).toContain("screen_time_pause");

  clock += MIN;
  const off = await pause(false, { threadId: BUBBLE_ENGINE }, "Alex wants bedtime back");
  expect(off.isError).toBe(false);
  expect(loadState().screenTimePause).toMatchObject({ paused: false, at: iso(clock), reason: "Alex wants bedtime back" });
  expect(loadState().screenTimePause!.history.map(h => h.paused)).toEqual([true, false]);
  expect((await callHygieneTool("screen_time_lock_status", {}, { threadId: BUBBLE_ENGINE })).text).toContain("Locks not paused");
  await flushWakes();
  expect(wakes).toEqual([]);
});

test("while paused no bedtime path counts a bypass or makes a debt, and each says the lock is paused", async () => {
  await pause(true);
  // BYPASS needs no phrase: nothing is counted.
  const bypass = await api("/bedtime/bypass", { phrase: "BYPASS" });
  expect(bypass.body).toMatchObject({ ok: true, granted: true });
  expect(bypass.body.message).toContain("paused");
  expect(bypass.body.gate.bedtime_unlock_until).toBe(iso(clock + 15 * MIN));
  expect(loadState().bedtime?.phrase).toBeUndefined();
  nothingCounted();

  // The bedtime shield's Emergency button.
  clock += 20 * MIN;
  const tap = await api("/bypass", { source: "cairn-bedtime", at: iso(clock), minutes: 15 });
  expect(tap.body).toMatchObject({ ok: true, applied: true, debt_id: null, until: iso(clock + 15 * MIN) });
  nothingCounted();

  // A request Bubble approves.
  clock += 20 * MIN;
  expect((await api("/bedtime/request", { id: "req-1", reason: "taxi" })).code).toBe(200);
  await flushWakes();
  expect(wakes.at(-1)!.text).toContain("paused");
  const approve = await callHygieneTool("bedtime_unlock_approve", { id: "req-1", reason: "ok" }, { threadId: BUBBLE_ENGINE });
  expect(approve.isError).toBe(false);
  expect(approve.text).toContain("paused");
  expect(loadState().bedtime!.requests[0]).toMatchObject({ status: "approved", unlockUntil: iso(clock + 15 * MIN) });
  expect(loadState().bedtime!.requests[0].debtId).toBeUndefined();
  nothingCounted();

  // The free unlock is not spent on a paused lock.
  clock += 20 * MIN;
  const free = await http("/hygiene/api/v1/bedtime/free", { id: "free-1" });
  expect(free.body).toMatchObject({ ok: true, granted: true });
  expect(free.body.message).toContain("paused");
  expect(loadState().bedtime!.freeUnlocks ?? []).toEqual([]);
  expect((await status()).bedtime_free.available).toBe(true);
  nothingCounted();
});

/** The phone's Screen Time report: its zone and wake time are the adult filter's night clock. */
const telemetry = async (zone = "Asia/Jakarta", wake = 420) => expect((await api("/screen-time/status", {
  version: 1, build: "123", reported_at: iso(clock), authorization: "approved", time_zone: zone,
  bedtime_enabled: false, late_start_minute: 1380, full_start_minute: 0, wake_minute: wake,
  late_app_count: 2, late_category_count: 0, late_web_count: 0,
  allowlist_app_count: 1, allowlist_category_count: 0, allowlist_web_count: 0,
  scheduled_at: iso(clock - MIN), adult_filter_enabled: true, adult_filter_applied: true, adult_filter_unlock_until: null,
})).code).toBe(200);
// 12:00, 00:30 and 23:55 in Jakarta (UTC+7, wake 07:00).
const WIB_NOON = Date.parse("2026-11-24T05:00:00Z");
const WIB_0030 = Date.parse("2026-11-24T17:30:00Z");
const WIB_2355 = Date.parse("2026-11-24T16:55:00Z");

test("while paused the adult-filter BYPASS grants 15 minutes by day with nothing counted, and says so again", async () => {
  clock = WIB_NOON;
  await telemetry();
  expect((await pause(true)).isError).toBe(false);
  const r = await api("/adult-filter/bypass", { phrase: "BYPASS" });
  expect(r.body).toMatchObject({ ok: true, granted: true });
  expect(r.body.message).toContain("paused");
  expect(r.body.gate.adult_filter_unlock_until).toBe(iso(clock + 15 * MIN));
  expect(loadState().adultFilter?.phrase).toBeUndefined();
  clock += MIN;
  const again = await api("/adult-filter/bypass", { phrase: "BYPASS" });
  expect(again.body).toMatchObject({ ok: true, granted: true });
  expect(again.body.message).toContain("paused");
  nothingCounted();
});

test("while paused the phone still blocks adult sites from 00:00 to wake, and the reply says so instead of promising an unlock", async () => {
  await telemetry();
  expect((await pause(true)).isError).toBe(false);
  clock = WIB_0030;
  const r = await api("/adult-filter/bypass", { phrase: "BYPASS" });
  expect(r.body).toMatchObject({ ok: true, granted: false });
  expect(r.body.message).toContain("Adult sites stay blocked until 07:00.");
  expect(r.body.message).toContain("paused");
  expect(r.body.message).toContain("off switch");
  expect(r.body.gate).not.toHaveProperty("adult_filter_unlock_until");
  expect(loadState().adultFilter?.unlockUntil).toBeUndefined();
  // At 23:55 the 15 minutes end at 00:00, as on the phone.
  clock = WIB_2355;
  const late = await api("/adult-filter/bypass", { phrase: "BYPASS" });
  expect(late.body.granted).toBe(true);
  expect(late.body.gate.adult_filter_unlock_until).toBe(iso(WIB_2355 + 5 * MIN));
  // Stored and promised cut too, not only the value handed out.
  expect(late.body.message).toContain(`until ${iso(WIB_2355 + 5 * MIN)}.`);
  expect(loadState().adultFilter?.unlockUntil).toBe(iso(WIB_2355 + 5 * MIN));
  nothingCounted();
});

test("while paused a stored grant that runs past 00:00 is not handed out inside the window", async () => {
  await telemetry();
  expect((await pause(true)).isError).toBe(false);
  // An uncut grant from before midnight, as an older proxy stored them.
  const s = loadState();
  s.adultFilter = { ...s.adultFilter, unlockUntil: iso(WIB_0030 + 10 * MIN) };
  writeFileSync(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
  resetGateCache();
  clock = WIB_0030;
  const r = await api("/adult-filter/bypass", { phrase: "BYPASS" });
  expect(r.body).toMatchObject({ ok: true, granted: false });
  expect(r.body.message).toContain("Adult sites stay blocked until 07:00.");
  expect(r.body.gate).not.toHaveProperty("adult_filter_unlock_until");
  nothingCounted();
});

test("while paused, without a phone clock the adult-filter BYPASS still fails closed", async () => {
  expect((await pause(true)).isError).toBe(false);
  const r = await api("/adult-filter/bypass", { phrase: "BYPASS" });
  expect(r.body).toMatchObject({ ok: true, granted: false });
  expect(r.body.message).toContain("time zone");
  expect(r.body.message).toContain("paused");
  expect(r.body.gate).not.toHaveProperty("adult_filter_unlock_until");
  nothingCounted();
});

test("a repeated bedtime BYPASS while paused still says the locks are paused, also for a grant from before the pause", async () => {
  // Unpaused first: a counted grant.
  await api("/bedtime/bypass", { phrase: "BYPASS" });
  expect((await api("/bedtime/bypass", { phrase: "BYPASS apple birch cloud" })).body.granted).toBe(true);
  expect((await pause(true)).isError).toBe(false);
  const during = await api("/bedtime/bypass", { phrase: "BYPASS" });
  expect(during.body.granted).toBe(true);
  expect(during.body.message).toContain("paused");
  clock += 20 * MIN;
  await api("/bedtime/bypass", { phrase: "BYPASS" });
  clock += MIN;
  const again = await api("/bedtime/bypass", { phrase: "BYPASS" });
  expect(again.body.granted).toBe(true);
  expect(again.body.message).toContain("paused");
  expect(loadState().bypass.count).toBe(1);
});

test("the hygiene photo gate is not paused: a hygiene shield tap still costs a debt", async () => {
  writeFileSync(process.env.HYGIENE_GATE_STATE!, JSON.stringify(emptyState(iso(START - 86400_000))));
  resetGateCache();
  expect((await pause(true)).isError).toBe(false);
  expect(loadState().screenTimePause?.paused).toBe(true);
  const r = await api("/bypass", { source: "cairn-shield", at: iso(clock), minutes: 30 });
  expect(r.body.applied).toBe(true);
  expect(r.body.debt_id).not.toBeNull();
  expect(loadState().bypass.count).toBe(1);
  expect(loadState().debts).toHaveLength(1);
});

test("while paused Bubble cannot turn a lock back on, by its own change or an approval; lifting the pause allows it", async () => {
  // Sent before the pause and not yet applied: the pause replaces it.
  expect((await bubbleSet("bedtime_enabled", true)).isError).toBe(false);
  const earlier = loadState().settingsLock!.requests[0].id;
  const paused = await pause(true);
  expect(paused.text).toContain("Bedtime block");
  expect(loadState().settingsLock!.requests.find(r => r.id === earlier)!.status).toBe("superseded");
  expect((await status()).screen_time_lock.changes).toEqual([]);

  for (const field of ["bedtime_enabled", "gate_enabled", "adult_filter_enabled"]) {
    const r = await bubbleSet(field, true);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("paused");
  }
  expect((await local("/hygiene/screen-time/set", { field: "gate_enabled", value: true, reason: "x", by: `chat:${BUBBLE_ENGINE}` })).code).toBe(409);
  // Turning off, the wake time and app picks still work.
  expect((await bubbleSet("adult_filter_enabled", false)).isError).toBe(false);
  expect((await bubbleSet("wake_minute", 480)).isError).toBe(false);
  expect((await bubbleSet("late_apps", "pick")).isError).toBe(false);

  // Alex asks from the phone: Bubble may deny it, not approve it.
  for (const id of ["on-1", "on-2"])
    expect((await api("/screen-time/change", { id, reason: "I want it back", change: { field: "gate_enabled", before: false, after: true } })).code).toBe(200);
  await flushWakes();
  expect(wakes.at(-1)!.text).toContain("paused");
  const approve = await callHygieneTool("screen_time_change_approve", { id: "on-1", reason: "ok" }, { threadId: BUBBLE_ENGINE });
  expect(approve.isError).toBe(true);
  expect(approve.text).toContain("paused");
  expect(loadState().settingsLock!.requests.find(r => r.id === "on-1")!.status).toBe("pending");
  expect((await callHygieneTool("screen_time_change_deny", { id: "on-2", reason: "paused" }, { threadId: BUBBLE_ENGINE })).isError).toBe(false);
  expect((await api("/screen-time/change", { id: "off-1", reason: "off", change: { field: "bedtime_enabled", before: true, after: false } })).code).toBe(200);
  expect((await callHygieneTool("screen_time_change_approve", { id: "off-1", reason: "ok" }, { threadId: BUBBLE_ENGINE })).isError).toBe(false);

  await pause(false);
  expect((await callHygieneTool("screen_time_change_approve", { id: "on-1", reason: "ok" }, { threadId: BUBBLE_ENGINE })).isError).toBe(false);
  expect((await bubbleSet("bedtime_enabled", true)).isError).toBe(false);
  expect((await status()).screen_time_lock.changes.map((c: any) => c.field).sort()).toEqual(["adult_filter_enabled", "bedtime_enabled", "gate_enabled", "late_apps", "wake_minute"]);
});

test("once the pause is lifted the bedtime and adult-filter bypasses count again", async () => {
  expect((await pause(true)).isError).toBe(false);
  expect((await pause(false)).isError).toBe(false);
  expect(loadState().screenTimePause).toMatchObject({ paused: false });
  expect(loadState().screenTimePause!.history.map(h => h.paused)).toEqual([true, false]);
  const r = await api("/bedtime/bypass", { phrase: "BYPASS" });
  expect(r.body.granted).toBe(false);
  expect(r.body.message).toContain("BYPASS apple birch cloud");
  expect((await api("/bedtime/bypass", { phrase: "BYPASS apple birch cloud" })).body.granted).toBe(true);
  expect(loadState().bypass.count).toBe(1);
  expect(loadState().debts).toHaveLength(1);
  // No phone clock: unpaused, the adult filter fails closed again.
  expect((await api("/adult-filter/bypass", { phrase: "BYPASS" })).body.granted).toBe(false);
});
