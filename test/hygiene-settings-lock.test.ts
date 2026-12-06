import { afterEach, beforeEach, expect, test } from "bun:test";
import { pbkdf2Sync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setAuthenticator } from "../src/hygiene-api";
import { emptyState } from "../src/hygiene";
import { flushWakes, loadState, resetGateCache, setGateDeps, shieldSignature, startWakeRetries, statePath } from "../src/hygiene-gate";
import { enqueueWake, wakesIdle } from "../src/hygiene-wake";
import { callHygieneTool, setHygieneFetcher, ROUTES, HYGIENE_TOOL_NAMES, HYGIENE_TOOLS } from "../src/hygiene-mcp";
import { BUBBLE, BUBBLE_ENGINE, fakeTodayDb } from "./today-db";
import { saltFingerprint } from "../src/hygiene-settings-lock";

const OTHER_CHAT = "01a22444-f531-7490-b7bd-978a7062e4c0";
const START = Date.parse("2026-11-28T15:05:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
let clock = START;
let dir: string;
let saved: Record<string, string | undefined>;
let wakes: Array<{ id: string; thread: string; text: string }>;
beforeEach(() => {
  saved = Object.fromEntries(["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "PROXY_STATE_DIR", "PROXY_API_KEY", "TODAY_DB_PATH"].map(k => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "settings-lock-test-"));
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
  setAuthenticator(async token => ({
    phone: { id: "phone", name: "phone", role: "phone" }, phone2: { id: "phone-2", name: "ipad", role: "phone" },
    admin: { id: "admin", name: "mac", role: "admin" }, agent: { id: "agent", name: "agent", role: "agent" },
  } as Record<string, { id: string; name: string; role: string }>)[token] ?? null);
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
const api = (path: string, body?: unknown, token = "phone") => http(`/hygiene/api/v1${path}`, body, token);
const local = (path: string, body?: unknown, method = "POST") => http(path, body, "local-test-key", false, method);
const status = () => http("/hygiene/api/v1/status", undefined, "phone", true, "GET");
const lock = async () => (await status()).body.screen_time_lock;
const wakeOff = { field: "bedtime_enabled", before: true, after: false };
const ask = (id = "req-1", change: unknown = wakeOff, reason = "Flight lands at 02:00") => api("/screen-time/change", { id, reason, change });
const decide = (approve = true, id = "req-1", meta: unknown = { threadId: BUBBLE_ENGINE }) =>
  callHygieneTool(approve ? "screen_time_change_approve" : "screen_time_change_deny", { id, reason: "Travel" }, meta);
const bubbleSet = (field: string, value: unknown, meta: unknown = { threadId: BUBBLE_ENGINE }) =>
  callHygieneTool("screen_time_set", { field, value, reason: "Alex asked in chat" }, meta);

const SALT = Buffer.from("0123456789abcdef0123456789abcdef");
const passcodeBody = (code = "4821093756", salt = SALT, iterations = 600_000) => ({
  kdf: "pbkdf2-sha256", iterations, digits: 10, salt: salt.toString("base64"),
  hash: pbkdf2Sync(code, salt, iterations, 32, "sha256").toString("base64"),
});

function report(extra: Record<string, unknown> = {}) {
  return {
    version: 1, build: "202611290100", reported_at: iso(clock), authorization: "approved", time_zone: "Asia/Jakarta",
    bedtime_enabled: true, late_start_minute: 1380, full_start_minute: 0, wake_minute: 420,
    late_app_count: 2, late_category_count: 0, late_web_count: 0, allowlist_app_count: 5, allowlist_category_count: 0,
    allowlist_web_count: 1, scheduled_at: null, adult_filter_enabled: true, adult_filter_applied: true,
    adult_filter_unlock_until: null, bedtime_full_from: true, ...extra,
  };
}

const use = (id: string, extra: Record<string, unknown> = {}) => ({
  id, at: iso(clock - 30 * MIN), outcome: "unlocked", failures: 0, build: "202611290100",
  changes: [{ field: "wake_minute", before: 420, after: 570 }, { field: "late_apps", before: "2 apps, 0 sites (a1b2c3)", after: "1 app, 0 sites (d4e5f6)" }],
  ...extra,
});

test("a change request persists, wakes Bubble once, changes nothing, and rejects a changed replay", async () => {
  const sigBefore = shieldSignature();
  const first = await ask();
  expect(first.code).toBe(200);
  expect(first.body).toMatchObject({ ok: true, id: "req-1", status: "pending", duplicate: false });
  expect(first.body.gate.screen_time_lock.changes).toEqual([]);
  await flushWakes();
  expect(wakes).toHaveLength(1);
  expect(wakes[0].thread).toBe(BUBBLE);
  expect(wakes[0].text).toContain("req-1");
  expect(wakes[0].text).toContain("Bedtime block on → off");
  expect(wakes[0].text).toContain("Flight lands at 02:00");
  expect(wakes[0].text).toContain("screen_time_change_approve");
  resetGateCache();
  expect((await ask()).body.duplicate).toBe(true);
  await flushWakes();
  expect(wakes).toHaveLength(1);
  expect((await ask("req-1", wakeOff, "another reason")).code).toBe(409);
  expect((await ask("req-1", { field: "bedtime_enabled", before: false, after: true })).code).toBe(409);
  expect((await lock()).changes).toEqual([]);
  expect((await lock()).requests).toEqual([{ id: "req-1", status: "pending" }]);
  expect(shieldSignature()).toBe(sigBefore);
});

test("a request is validated before anything is stored; agents and strangers are refused", async () => {
  for (const change of [
    null, {}, { field: "nope", before: 1, after: 2 }, { field: "wake_minute", before: 420, after: 10 },
    { field: "wake_minute", before: 420, after: 420 }, { field: "wake_minute", before: 420, after: 600.5 },
    { field: "bedtime_enabled", before: true, after: "false" },
    { field: "adult_filter_enabled", before: true, after: "off" }, { field: "adult_filter_enabled", before: false, after: false },
    { field: "late_apps", before: null, after: true }, { field: "late_apps", before: 3, after: "pick" },
    { field: "gate_enabled", before: true, after: false, extra: 1 },
    // The phone always says what it has, so a stale approval can be told apart.
    { field: "wake_minute", before: null, after: 600 }, { field: "gate_enabled", after: false },
  ]) expect((await ask("req-x", change)).code).toBe(400);
  for (const body of [{ id: "bad/id", reason: "x", change: wakeOff }, { id: "a", reason: " ", change: wakeOff }, { id: "a", reason: "x".repeat(1001), change: wakeOff }, { id: "a", reason: "x", change: wakeOff, more: 1 }])
    expect((await api("/screen-time/change", body)).code).toBe(400);
  expect((await api("/screen-time/change", { id: "a", reason: "x", change: wakeOff }, "agent")).code).toBe(403);
  expect((await api("/screen-time/change", { id: "a", reason: "x", change: wakeOff }, "nobody")).code).toBe(401);
  expect(loadState().settingsLock?.requests ?? []).toEqual([]);
  await flushWakes();
  expect(wakes).toHaveLength(0);
});

test("only Bubble approves, by id; the approval reaches the phone once and expires", async () => {
  await ask();
  expect((await decide(true, "req-1", { threadId: OTHER_CHAT })).isError).toBe(true);
  expect((await decide(true, "req-1", null)).isError).toBe(true);
  // The local route checks the stamped caller too.
  expect((await local("/hygiene/screen-time/change/approve", { id: "req-1", reason: "x", by: `chat:${OTHER_CHAT}` })).code).toBe(403);
  expect((await lock()).changes).toEqual([]);
  expect((await decide(true, "nope")).isError).toBe(true);
  const sigBefore = shieldSignature();
  const r = await decide();
  expect(r.isError).toBe(false);
  // Approving wakes the phone so it can apply the change.
  expect(shieldSignature()).not.toBe(sigBefore);
  const l = await lock();
  expect(l.changes).toEqual([{ id: "req-1", source: "request", field: "bedtime_enabled", before: true, after: false, expires_at: iso(clock + 15 * MIN) }]);
  expect(l.requests).toEqual([{ id: "req-1", status: "approved" }]);
  // Repeating the same decision is idempotent; reversing it is refused.
  expect((await decide()).isError).toBe(false);
  expect((await decide(false)).isError).toBe(true);
  clock += 15 * MIN;
  expect((await lock()).changes).toEqual([]);
  expect((await lock()).requests).toEqual([{ id: "req-1", status: "expired" }]);
});

test("a request that waited 15 minutes cannot be approved; a denial grants nothing", async () => {
  await ask("old");
  clock += 15 * MIN;
  expect((await decide(true, "old")).isError).toBe(true);
  expect((await lock()).requests).toEqual([{ id: "old", status: "expired" }]);
  await ask("req-2");
  expect((await decide(false, "req-2")).isError).toBe(false);
  expect((await lock()).changes).toEqual([]);
  expect((await lock()).requests).toContainEqual({ id: "req-2", status: "denied" });
});

test("the phone reports the result once; an applied change never comes back", async () => {
  await ask();
  await decide();
  expect((await api("/screen-time/change/result", { id: "req-1", result: "applied", before: true, after: false })).code).toBe(200);
  expect((await lock()).changes).toEqual([]);
  expect((await lock()).requests).toEqual([{ id: "req-1", status: "applied" }]);
  // A retry of the same report is fine; a different outcome is refused.
  expect((await api("/screen-time/change/result", { id: "req-1", result: "applied", before: true, after: false })).code).toBe(200);
  expect((await api("/screen-time/change/result", { id: "req-1", result: "stale" })).code).toBe(409);
  expect((await api("/screen-time/change/result", { id: "missing", result: "applied" })).code).toBe(404);
  await ask("req-3", { field: "wake_minute", before: 420, after: 480 });
  // Only an approved change has a result.
  expect((await api("/screen-time/change/result", { id: "req-3", result: "applied" })).code).toBe(409);
  expect((await api("/screen-time/change/result", { id: "req-1", result: "weird" })).code).toBe(400);
  expect(loadState().settingsLock!.requests.find(r => r.id === "req-1")).toMatchObject({ status: "applied", result: { result: "applied", before: true, after: false }, resultBy: "cairn:phone" });
});

test("a result comes from the phone the change was for; a superseded change still takes its result; a long error is cut", async () => {
  await ask("req-a", { field: "wake_minute", before: 420, after: 480 });
  await decide(true, "req-a");
  const result = (id: string, token = "phone", extra: Record<string, unknown> = {}) =>
    http("/hygiene/api/v1/screen-time/change/result", { id, result: "applied", before: 420, after: 480, ...extra }, token);
  // Another phone, or a non-phone device, cannot settle it.
  expect((await result("req-a", "phone2")).code).toBe(403);
  expect((await result("req-a", "admin")).code).toBe(403);
  // Bubble replaced it before the phone's report came in: the phone had applied it, so it counts.
  expect((await bubbleSet("wake_minute", 540)).isError).toBe(false);
  expect(loadState().settingsLock!.requests.find(r => r.id === "req-a")!.status).toBe("superseded");
  expect((await result("req-a")).code).toBe(200);
  expect(loadState().settingsLock!.requests.find(r => r.id === "req-a")).toMatchObject({ status: "applied", resultBy: "cairn:phone" });
  // A Bubble change has no asking phone: any phone may report it, nothing else.
  const bubbleId = (await lock()).changes[0].id as string;
  expect(bubbleId).toMatch(/^bubble-[0-9a-f-]{36}$/);
  expect((await result(bubbleId, "admin", { result: "failed", error: "x" })).code).toBe(403);
  expect((await result(bubbleId, "phone2", { result: "failed", error: "e".repeat(500) })).code).toBe(200);
  expect(loadState().settingsLock!.requests.find(r => r.id === bubbleId)!.result!.error).toBe("e".repeat(200));
});

test("Bubble's changes get ids that never collide, even at one instant once old entries are pruned", async () => {
  // The clock stands still: an id built from the time and the list's length repeats past 500.
  for (let i = 0; i < 503; i++) expect((await bubbleSet("wake_minute", 15 + (i % 1000))).isError).toBe(false);
  const ids = loadState().settingsLock!.requests.map(r => r.id);
  expect(ids.length).toBe(500);
  expect(new Set(ids).size).toBe(ids.length);
}, 30_000);

test("the adult filter turns off like the other switches: a phone request Bubble approves, or Bubble's own change", async () => {
  // Alex, 01:09 MST Dec 6: the Screen Time locks are too much change at once.
  const off = { field: "adult_filter_enabled", before: true, after: false };
  const r = await ask("adult-off", off, "Too much at once");
  expect(r.code).toBe(200);
  await flushWakes();
  expect(wakes.at(-1)!.text).toContain("Adult-site filter on → off");
  expect((await decide(true, "adult-off")).isError).toBe(false);
  expect((await lock()).changes).toEqual([{ id: "adult-off", source: "request", field: "adult_filter_enabled", before: true, after: false, expires_at: iso(clock + 15 * MIN) }]);
  expect((await api("/screen-time/change/result", { id: "adult-off", result: "applied", before: true, after: false })).code).toBe(200);
  const set = await bubbleSet("adult_filter_enabled", false);
  expect(set.isError).toBe(false);
  expect(set.text).toContain("Adult-site filter → off");
  expect((await lock()).changes).toMatchObject([{ source: "bubble", field: "adult_filter_enabled", before: null, after: false }]);
  // Turning it back on is the same switch.
  expect((await bubbleSet("adult_filter_enabled", true)).isError).toBe(false);
  expect((await lock()).changes).toMatchObject([{ source: "bubble", field: "adult_filter_enabled", after: true }]);
  // A switch only takes a switch value; the tool says the filter has an off switch now.
  const tool = HYGIENE_TOOLS.find(t => t.name === "screen_time_set")!;
  expect(tool.description).not.toContain("can only be turned on");
});

test("a stale result wakes Bubble so the change can be asked again", async () => {
  await ask("req-s", { field: "wake_minute", before: 420, after: 480 });
  await decide(true, "req-s");
  await flushWakes();
  wakes = [];
  expect((await api("/screen-time/change/result", { id: "req-s", result: "stale", before: 450 })).code).toBe(200);
  await flushWakes();
  expect(wakes).toHaveLength(1);
  expect(wakes[0].text).toContain("req-s");
  expect(wakes[0].text).toContain("stale");
});

test("Bubble changes settings from the proxy where Apple allows; only Bubble", async () => {
  expect((await bubbleSet("wake_minute", 540, { threadId: OTHER_CHAT })).isError).toBe(true);
  expect((await bubbleSet("adult_filter_enabled", "off")).isError).toBe(true);
  expect((await bubbleSet("wake_minute", 5)).isError).toBe(true);
  expect((await local("/hygiene/screen-time/set", { field: "wake_minute", value: 540, reason: "x", by: `chat:${OTHER_CHAT}` })).code).toBe(403);
  expect((await lock()).changes).toEqual([]);
  expect((await bubbleSet("wake_minute", 540)).isError).toBe(false);
  let changes = (await lock()).changes;
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({ source: "bubble", field: "wake_minute", before: null, after: 540, expires_at: iso(clock + 24 * 60 * MIN) });
  // A newer value for the same field replaces the older one, so the phone never applies both.
  clock += MIN;
  expect((await bubbleSet("wake_minute", 600)).isError).toBe(false);
  changes = (await lock()).changes;
  expect(changes.map((c: any) => c.after)).toEqual([600]);
  // Opaque app picks: Bubble can only open the picker once on the phone.
  expect((await bubbleSet("late_apps", "pick")).isError).toBe(false);
  expect((await bubbleSet("late_apps", 3)).isError).toBe(true);
  expect((await lock()).changes.map((c: any) => c.field).sort()).toEqual(["late_apps", "wake_minute"]);
  clock += 24 * 60 * MIN;
  expect((await lock()).changes).toEqual([]);
});

test("the passcode hash is provisioned locally only, and status carries it to the phone", async () => {
  expect((await lock()).passcode).toBeNull();
  // Through Tailscale (forwarded) the local route is unreachable.
  expect((await http("/hygiene/screen-time/passcode", passcodeBody(), "local-test-key", true)).code).toBe(403);
  expect((await http("/hygiene/screen-time/passcode", passcodeBody(), "wrong", false)).code).toBe(401);
  for (const bad of [
    { ...passcodeBody(), kdf: "md5" }, { ...passcodeBody(), iterations: 10 }, { ...passcodeBody(), digits: 4 },
    // What the phone would refuse is refused here too: 10 digits, at least 600k iterations.
    passcodeBody("4821093756", SALT, 100_000), { ...passcodeBody(), digits: 8 }, { ...passcodeBody(), digits: 12 },
    { ...passcodeBody(), salt: "short" }, { ...passcodeBody(), hash: Buffer.alloc(16).toString("base64") },
    { ...passcodeBody(), plaintext: "4821093756" },
  ]) expect((await local("/hygiene/screen-time/passcode", bad)).code).toBe(400);
  const body = passcodeBody("4821093756", SALT, 600_000);
  const set = await local("/hygiene/screen-time/passcode", body);
  expect(set.code).toBe(200);
  expect(set.body).toMatchObject({ ok: true, generation: 1, duplicate: false });
  expect((await lock()).passcode).toEqual({ ...body, generation: 1 });
  // The POST is retried after a lost answer: same hash, same generation.
  expect((await local("/hygiene/screen-time/passcode", body)).body).toMatchObject({ generation: 1, duplicate: true });
  const next = passcodeBody("7777777777", Buffer.from("fedcba9876543210fedcba9876543210"), 600_000);
  expect((await local("/hygiene/screen-time/passcode", next)).body.generation).toBe(2);
  expect((await lock()).passcode.generation).toBe(2);
  await flushWakes();
  const notice = wakes.find(w => w.text.includes("passcode") && w.text.includes("generation 2"));
  expect(notice?.text).toContain(`salt ${saltFingerprint(next.salt)}`);
  expect(notice?.text).toContain("does not clear the phone's failed tries");
  for (const w of wakes) expect(w.text).not.toContain(next.hash);
  // Only phones, the devices that check it, get the hash.
  const admin = await http("/hygiene/api/v1/status", undefined, "admin", true, "GET");
  expect(admin.code).toBe(200);
  expect(admin.body.screen_time_lock.passcode).toBeNull();
  expect(JSON.stringify(admin.body)).not.toContain(next.hash);
});

test("Bubble resets the passcode's failure lockout; no other chat can, and the MCP view never shows the hash", async () => {
  await local("/hygiene/screen-time/passcode", passcodeBody());
  expect((await lock()).reset_generation).toBe(0);
  expect((await callHygieneTool("screen_time_passcode_reset", { reason: "typo storm" }, { threadId: OTHER_CHAT })).isError).toBe(true);
  expect((await callHygieneTool("screen_time_passcode_reset", { reason: "" }, { threadId: BUBBLE_ENGINE })).isError).toBe(true);
  expect((await local("/hygiene/screen-time/passcode/reset", { reason: "x", by: `chat:${OTHER_CHAT}` })).code).toBe(403);
  expect((await lock()).reset_generation).toBe(0);
  expect((await callHygieneTool("screen_time_passcode_reset", { reason: "Alex mistyped offline" }, { threadId: BUBBLE_ENGINE })).isError).toBe(false);
  expect((await lock()).reset_generation).toBe(1);
  const view = await callHygieneTool("screen_time_lock_status", {}, { threadId: BUBBLE_ENGINE });
  expect(view.isError).toBe(false);
  expect(view.text).toContain("generation 1");
  expect(view.text).toContain("reset 1");
  expect(view.text).toContain(`salt ${saltFingerprint(passcodeBody().salt)}`);
  // Pinned, from Python's hashlib: the provisioning script and the 1Password title use the same one.
  expect(saltFingerprint(passcodeBody().salt)).toBe("2cf5e6ec");
  expect(JSON.stringify(view)).not.toContain(passcodeBody().hash);
  expect(JSON.stringify(view)).not.toContain(passcodeBody().salt);
  expect(JSON.stringify((await local("/hygiene/screen-time/lock", undefined, "GET")).body)).not.toContain(passcodeBody().hash);
  expect(HYGIENE_TOOL_NAMES).toContain("screen_time_set");
});

test("passcode uses, failed tries included, are stored once and Bubble gets the diff", async () => {
  const uses = [use("use-1"), use("use-2", { outcome: "failed", failures: 3, changes: [] }), use("use-3", { outcome: "locked_out", failures: 10, changes: [] })];
  const r = await api("/screen-time/passcode-uses", { uses });
  expect(r.code).toBe(200);
  expect(r.body.acknowledged).toEqual(["use-1", "use-2", "use-3"]);
  await flushWakes();
  expect(wakes).toHaveLength(1);
  const text = wakes[0].text;
  expect(text).toContain("passcode");
  expect(text).toContain("Wake time 07:00 → 09:30");
  // Phone-reported text is quoted, so it reads as data.
  expect(text).toContain('Late-night apps "2 apps, 0 sites (a1b2c3)" → "1 app, 0 sites (d4e5f6)"');
  expect(text).toContain("failed try (3 of 10)");
  expect(text).toContain("locked out");
  // A retry after a lost answer stores nothing new and wakes no one.
  expect((await api("/screen-time/passcode-uses", { uses })).body.acknowledged).toEqual(["use-1", "use-2", "use-3"]);
  await flushWakes();
  expect(wakes).toHaveLength(1);
  expect(loadState().settingsLock!.uses).toHaveLength(3);
  expect(loadState().settingsLock!.uses![0]).toMatchObject({ id: "use-1", device_id: "phone" });
});

test("passcode-use reports are strictly validated; one bad use never holds back the rest", async () => {
  for (const bad of [
    {}, { uses: "x" }, { uses: [] }, { uses: [use("bad/id")] }, { uses: ["x"] },
    { uses: Array.from({ length: 51 }, (_, i) => use(`u${i}`)) }, { uses: [use("u")], extra: true },
  ]) expect((await api("/screen-time/passcode-uses", bad)).code).toBe(400);
  expect((await api("/screen-time/passcode-uses", { uses: [use("u")] }, "agent")).code).toBe(403);
  expect(loadState().settingsLock?.uses ?? []).toEqual([]);
  const malformed = [
    use("m1", { outcome: "maybe" }), use("m2", { changes: [{ field: "secret", before: 1, after: 2 }] }),
    use("m3", { changes: [{ field: "wake_minute", before: 1, after: "x".repeat(81) }] }), use("m4", { passcode: "1234567890" }),
  ];
  const r = await api("/screen-time/passcode-uses", { uses: [...malformed, use("good")] });
  expect(r.code).toBe(200);
  expect(r.body.acknowledged.sort()).toEqual(["good", "m1", "m2", "m3", "m4"]);
  expect(r.body.rejected).toEqual(["m1", "m2", "m3", "m4"]);
  expect(loadState().settingsLock!.uses!.map(u => u.id)).toEqual(["good"]);
  expect(JSON.stringify(loadState())).not.toContain("1234567890");
  await flushWakes();
  expect(wakes).toHaveLength(1);
  // What a malformed use changed still reaches Bubble, quoted as data, but never an unknown key.
  expect(wakes[0].text).toContain('Malformed passcode report "m2", kept as the phone sent it: {"id":"m2"');
  expect(wakes[0].text).toContain('"field":"secret","before":1,"after":2');
  expect(wakes[0].text).toContain('Malformed passcode report "m4"');
  expect(wakes[0].text).not.toContain("1234567890");
  expect(loadState().settingsLock!.rejectedUses!.map(u => u.id)).toEqual(["m1", "m2", "m3", "m4"]);
  expect(loadState().settingsLock!.rejectedUses![0]).toMatchObject({ device_id: "phone" });
  // A retry names them once; a use with no valid id is counted, not dropped silently.
  const again = await api("/screen-time/passcode-uses", { uses: [...malformed, { at: "x" }, use("good-2")] });
  expect(again.body.rejected).toEqual(["m1", "m2", "m3", "m4"]);
  await flushWakes();
  expect(wakes).toHaveLength(2);
  expect(wakes[1].text).not.toContain("Malformed");
  expect(wakes[1].text).toContain("1 more report(s) in the same upload had no valid id");
  expect(loadState().settingsLock!.rejectedUses).toHaveLength(4);
});

test("Screen Time access turned off in iOS reaches Bubble with what Cairn cleared", async () => {
  const revoked = use("rev-1", { outcome: "access_revoked", failures: 0, changes: [{ field: "bedtime_enabled", before: true, after: false }] });
  expect((await api("/screen-time/passcode-uses", { uses: [revoked] })).body.acknowledged).toEqual(["rev-1"]);
  await flushWakes();
  expect(wakes).toHaveLength(1);
  expect(wakes[0].text).toContain("Screen Time access was turned off in iOS Settings");
  expect(wakes[0].text).not.toContain("unlocked with the passcode");
});

test("old builds' Screen Time reports are accepted unchanged; a build that drops the lock wakes Bubble", async () => {
  const old = report();
  delete (old as any).bedtime_full_from;
  expect((await api("/screen-time/status", old)).code).toBe(200);
  expect((await api("/screen-time/status", report())).code).toBe(200);
  await flushWakes();
  expect(wakes).toHaveLength(0);
  expect((await api("/screen-time/status", report({ settings_lock: true }))).code).toBe(200);
  expect((await api("/screen-time/status", report({ settings_lock: "yes" }))).code).toBe(400);
  await flushWakes();
  expect(wakes).toHaveLength(0);
  clock += MIN;
  expect((await api("/screen-time/status", report({ build: "202611200000" }))).code).toBe(200);
  await flushWakes();
  expect(wakes).toHaveLength(1);
  expect(wakes[0].text).toContain("202611200000");
  expect(wakes[0].text).toContain("settings lock");
  // Once per drop, not once per report.
  clock += MIN;
  await api("/screen-time/status", report({ build: "202611200000" }));
  await flushWakes();
  expect(wakes).toHaveLength(1);
});

test("the kill switch stops new requests like bedtime ones, never the record of what the phone did", async () => {
  await ask();
  await decide();
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
  expect((await ask("req-2")).code).toBe(503);
  expect((await api("/screen-time/passcode-uses", { uses: [use("use-k")] })).code).toBe(200);
  expect((await api("/screen-time/change/result", { id: "req-1", result: "applied", before: true, after: false })).code).toBe(200);
  expect(loadState().settingsLock!.uses!.map(u => u.id)).toEqual(["use-k"]);
});

test("under the kill switch a lock report sends only the lock's notices, never the gate's other wakes", async () => {
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
  enqueueWake(statePath(), { id: "hygiene-notice-1-0123456789ab", thread: "11111111-2222-4333-8444-555555555555", at: new Date(clock).toISOString(), text: "a gate fault" });
  expect((await api("/screen-time/passcode-uses", { uses: [use("use-q", { outcome: "failed", failures: 1, changes: [] })] })).code).toBe(200);
  for (let i = 0; i < 50 && !wakes.length; i++) await Bun.sleep(5);
  await wakesIdle();
  expect(wakes.map(w => w.id)).not.toContain("hygiene-notice-1-0123456789ab");
  expect(wakes).toHaveLength(1);
  expect(wakes[0].text).toContain("failed try (1 of 10)");
});

test("under the kill switch a build that drops the lock sends only that notice, never the gate's other wakes", async () => {
  expect((await api("/screen-time/status", report({ settings_lock: true }))).code).toBe(200);
  await flushWakes();
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
  enqueueWake(statePath(), { id: "hygiene-notice-1-0123456789ab", thread: "11111111-2222-4333-8444-555555555555", at: new Date(clock).toISOString(), text: "a gate fault" });
  clock += MIN;
  expect((await api("/screen-time/status", report({ build: "202611200000" }))).code).toBe(200);
  for (let i = 0; i < 50 && !wakes.length; i++) await Bun.sleep(5);
  await wakesIdle();
  expect(wakes.map(w => w.id)).not.toContain("hygiene-notice-1-0123456789ab");
  expect(wakes).toHaveLength(1);
  expect(wakes[0].text).toContain("202611200000");
});

test("a superseded change that failed names the change that replaced it, not a redo", async () => {
  await ask("req-o", { field: "wake_minute", before: 420, after: 480 });
  await decide(true, "req-o");
  expect((await bubbleSet("wake_minute", 540)).isError).toBe(false);
  const newer = loadState().settingsLock!.requests.at(-1)!.id;
  await flushWakes();
  wakes = [];
  expect((await api("/screen-time/change/result", { id: "req-o", result: "stale", before: 540 })).code).toBe(200);
  await flushWakes();
  const text = wakes.map(w => w.text).join("\n");
  expect(text).toContain(`change "${newer}" replaced it`);
  expect(text).not.toContain("a new request or screen_time_set is needed");
});

test("while the kill switch is set, a lock notice that failed to send is still retried", async () => {
  let down = true;
  setGateDeps({ now: () => clock, bypassWords: () => "apple birch cloud", wake: async w => { if (down) return "retry"; wakes.push(w); return "sent"; } });
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
  expect((await api("/screen-time/passcode-uses", { uses: [use("use-d", { outcome: "failed", failures: 2, changes: [] })] })).code).toBe(200);
  await flushWakes();
  expect(wakes).toHaveLength(0);
  // Today comes back; only the retry timer can deliver it now.
  down = false;
  clock += 60 * MIN;
  const stop = startWakeRetries(10);
  for (let i = 0; i < 50 && !wakes.length; i++) await Bun.sleep(10);
  await stop();
  expect(wakes).toHaveLength(1);
  expect(wakes[0].text).toContain("failed try (2 of 10)");
});

test("another chat's lock tool call is refused before it reaches any gate route", async () => {
  await ask();
  const seen: string[] = [];
  setHygieneFetcher(async (route, body) => {
    seen.push(route);
    const r = ROUTES[route];
    const reply = await http(r.path, body, "local-test-key", false, r.method);
    return { status: reply.code, body: reply.body };
  });
  for (const [name, args] of [
    ["screen_time_change_approve", { id: "req-1", reason: "x" }], ["screen_time_change_deny", { id: "req-1", reason: "x" }],
    ["screen_time_set", { field: "wake_minute", value: 540, reason: "x" }], ["screen_time_passcode_reset", { reason: "x" }],
  ] as const) expect((await callHygieneTool(name, args, { threadId: OTHER_CHAT })).isError).toBe(true);
  expect(seen).toEqual([]);
  // Reading the log is open to any chat; it carries no hash.
  expect((await callHygieneTool("screen_time_lock_status", {}, { threadId: OTHER_CHAT })).isError).toBe(false);
  expect(seen).toEqual(["lockStatus"]);
});
