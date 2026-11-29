/**
 * Adult sites stay blocked from 00:00 until the morning unlock on the phone's wall clock
 * (Alex, 2026-11-29 19:55 WIB: "can you have it block adult sites past midnight then?").
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setAuthenticator } from "../src/hygiene-api";
import { emptyState } from "../src/hygiene";
import { flushWakes, loadState, resetGateCache, setGateDeps, shieldSignature } from "../src/hygiene-gate";

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
// 2026-11-29 23:59 WIB (UTC+7, no DST).
const WIB_2359 = Date.parse("2026-11-29T16:59:00Z");
const WIB_MIDNIGHT = Date.parse("2026-11-29T17:00:00Z");
let clock = WIB_2359;
let dir: string;
let saved: Record<string, string | undefined>;
const words = "apple birch cloud";
beforeEach(() => {
  saved = Object.fromEntries(["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "PROXY_STATE_DIR", "PROXY_API_KEY"].map(k => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "adult-midnight-test-"));
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.PROXY_API_KEY = "local-test-key";
  delete process.env.HYGIENE_GATE_REMOTE;
  clock = WIB_2359;
  resetGateCache();
  setGateDeps({ now: () => clock, bypassWords: () => words, wake: async () => "sent" });
  writeFileSync(process.env.HYGIENE_GATE_STATE, JSON.stringify(emptyState(iso(clock + 86400_000))));
  setAuthenticator(async token => token === "phone" ? { id: "phone", name: "phone", role: "phone" } : null);
});
afterEach(async () => {
  await flushWakes();
  setAuthenticator();
  setGateDeps({});
  resetGateCache();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  rmSync(dir, { recursive: true, force: true });
});
async function api(path: string, body?: unknown, method = "POST") {
  const r = await handleRequest(new Request(`http://localhost/hygiene/api/v1${path}`, {
    method, headers: { authorization: "Bearer phone", "content-type": "application/json", "x-forwarded-for": "100.64.1.1" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  }), "127.0.0.1");
  return { code: r.status, body: await r.json() as any };
}
const report = (zone = "Asia/Jakarta", wake = 420) => ({
  version: 1, build: "123", reported_at: iso(clock), authorization: "approved", time_zone: zone,
  bedtime_enabled: true, late_start_minute: 1380, full_start_minute: 0, wake_minute: wake,
  late_app_count: 2, late_category_count: 0, late_web_count: 0,
  allowlist_app_count: 1, allowlist_category_count: 0, allowlist_web_count: 0,
  scheduled_at: iso(clock - MIN), adult_filter_enabled: true, adult_filter_applied: true, adult_filter_unlock_until: null,
});
const telemetry = async (zone?: string, wake?: number) => expect((await api("/screen-time/status", report(zone, wake))).code).toBe(200);
const adult = (phrase = "BYPASS") => api("/adult-filter/bypass", { phrase });
const status = async () => (await api("/status", undefined, "GET")).body;

/** Nothing a refusal may touch: no phrase minted, no bypass counted, no debt. */
function untouched() {
  const s = loadState();
  expect(s.adultFilter?.phrase).toBeUndefined();
  expect(s.adultFilter?.unlockUntil).toBeUndefined();
  expect(s.bypass.count).toBe(0);
  expect(s.bypass.history).toEqual([]);
  expect(s.debts).toEqual([]);
}

async function expectRefused(until: string) {
  const r = await adult();
  expect(r.code).toBe(200);
  expect(r.body).toMatchObject({ ok: true, granted: false });
  expect(r.body.message).toBe(`Adult sites stay blocked until ${until}.`);
  expect(r.body.message).not.toContain("BYPASS");
  // Even the full phrase from an earlier challenge gets nothing.
  expect((await adult(`BYPASS ${words}`)).body.granted).toBe(false);
  expect(r.body.gate).not.toHaveProperty("adult_filter_unlock_until");
}

test("a pause granted at 23:59 ends at 00:00, not fifteen minutes later", async () => {
  await telemetry();
  expect((await adult()).body.granted).toBe(false);
  const grant = await adult(`BYPASS ${words}`);
  expect(grant.body).toMatchObject({ ok: true, granted: true, gate: { adult_filter_unlock_until: iso(WIB_MIDNIGHT) } });
  expect(loadState().adultFilter!.unlockUntil).toBe(iso(WIB_MIDNIGHT));
  // Still a bypass, with its debt.
  expect(loadState().bypass.count).toBe(1);
  expect(loadState().debts).toMatchObject([{ kind: "adult-filter" }]);
  clock = WIB_MIDNIGHT;
  expect(await status()).not.toHaveProperty("adult_filter_unlock_until");
});

test("00:30 and 06:59 are refused without a phrase, a bypass or a debt; 07:00 is allowed", async () => {
  await telemetry();
  for (const at of [WIB_MIDNIGHT, WIB_MIDNIGHT + 30 * MIN, WIB_MIDNIGHT + 419 * MIN]) {
    clock = at;
    await expectRefused("07:00");
    untouched();
  }
  clock = WIB_MIDNIGHT + 420 * MIN;
  const challenge = await adult();
  expect(challenge.body.granted).toBe(false);
  expect(challenge.body.message).toContain(`BYPASS ${words}`);
  expect((await adult(`BYPASS ${words}`)).body.gate.adult_filter_unlock_until).toBe(iso(clock + 15 * MIN));
});

test("the morning unlock is the reported wake time", async () => {
  await telemetry("Asia/Jakarta", 510);
  clock = WIB_MIDNIGHT + 480 * MIN;
  await expectRefused("08:30");
  clock = WIB_MIDNIGHT + 510 * MIN;
  expect((await adult()).body.message).toContain("BYPASS");
});

test("a stored grant that runs past midnight is cut at 00:00 and gone after it", async () => {
  await telemetry();
  const s = loadState();
  s.adultFilter = { unlockUntil: iso(WIB_MIDNIGHT + 20 * MIN) };
  writeFileSync(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
  resetGateCache();
  clock = WIB_MIDNIGHT - 4 * MIN;
  expect((await status()).adult_filter_unlock_until).toBe(iso(WIB_MIDNIGHT));
  const before = shieldSignature();
  clock = WIB_MIDNIGHT + MIN;
  expect(await status()).not.toHaveProperty("adult_filter_unlock_until");
  expect(shieldSignature()).not.toBe(before);
  // The active-grant shortcut doesn't hand it back either.
  const r = await adult(`BYPASS ${words}`);
  expect(r.body.granted).toBe(false);
  expect(r.body.message).toBe("Adult sites stay blocked until 07:00.");
});

test("the window follows the zone's wall clock across a DST change", async () => {
  // America/Los_Angeles falls back at 02:00 on 2026-11-01: midnight is PDT (07:00Z), 07:00 is PST
  // (15:00Z). Vancouver no longer falls back (permanent UTC-7 from Nov 2026), so it can't show this.
  clock = Date.parse("2026-11-01T06:50:00Z"); // 23:50 PDT, Oct 31
  await telemetry("America/Los_Angeles");
  expect((await adult()).body.granted).toBe(false);
  expect((await adult(`BYPASS ${words}`)).body.gate.adult_filter_unlock_until).toBe("2026-11-01T07:00:00.000Z");
  // 06:30 PST is 7.5 hours after midnight by elapsed time but still before the 07:00 unlock.
  clock = Date.parse("2026-11-01T14:30:00Z");
  await expectRefused("07:00");
  clock = Date.parse("2026-11-01T15:00:00Z");
  expect((await adult()).body.message).toContain("BYPASS");
});

test("without a Screen Time report the proxy can't tell the time there, so it refuses", async () => {
  clock = Date.parse("2026-11-29T05:00:00Z"); // midday in both Jakarta and Vancouver
  const r = await adult();
  expect(r.body).toMatchObject({ ok: true, granted: false });
  expect(r.body.message).toContain("time zone");
  expect(r.body.message).not.toContain("BYPASS");
  untouched();
  // A grant stored before this proxy knew of the window is not handed out either.
  const s = loadState();
  s.adultFilter = { unlockUntil: iso(clock + 10 * MIN) };
  writeFileSync(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
  resetGateCache();
  expect(await status()).not.toHaveProperty("adult_filter_unlock_until");
  await telemetry();
  expect((await status()).adult_filter_unlock_until).toBe(iso(clock + 10 * MIN));
});
