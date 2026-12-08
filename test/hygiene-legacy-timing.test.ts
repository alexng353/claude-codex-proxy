/**
 * dhg3 M2: the legacy timing rows (design-r5 §17.3, G2, D11). A hold here is an arming
 * save staged behind a release permit written straight into the permit file with a short
 * remaining life (`ttl`), so the bound is that life rather than the full G = 20 s.
 * T-7 and T-10 need a follower proxy and come with M3's hop; T-8 and T-13 are in M1's files.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime, type GateState } from "../src/hygiene";
import { CHECKING_TEXT, gateRequest, gateStatus, handleHygieneRoute, loadState, permitRequest, resetGateCache, setGateDeps, testOnlyRunInternals } from "../src/hygiene-gate";
import { PERMIT_MS, permitsPath, readPermits, releasePermitLock, tryPermitLock, openPermits, type Permit, type PermitFile } from "../src/hygiene-permits";
import { monoMs, self } from "../src/hygiene-run";
import { whileChecking } from "../src/hygiene-wake";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const DAY = "2026-10-08";
const at = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return zonedTime(DAY, h * 60 + m);
};
const iso = (ms: number) => new Date(ms).toISOString();
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const B = "01a15cc2-0000-7000-8000-000000000001";

let directory = "";
let run = 0;
let clock = at("04:30");
const saved: Record<string, string | undefined> = {};
const statePath = () => process.env.HYGIENE_GATE_STATE!;
const disk = (): GateState & Record<string, any> => JSON.parse(readFileSync(statePath(), "utf8"));
const permitFile = (): PermitFile => JSON.parse(readFileSync(permitsPath(statePath()), "utf8"));
const put = (state: unknown) => {
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
};
const baseState = () => ({ version: 1, startsAt: iso(at("05:00")), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [] as unknown[], notes: [], extraGatedTriggers: [] });
const penance = (id = "p") => ({ id, at: iso(clock - 60_000), skipped: [], items: [], status: "penance", ruledAt: iso(clock - 60_000), penance: { description: "x", setAt: iso(clock - 60_000) } });
const SHA = "c".repeat(64);
const openPermit = (ttlMs: number, shas: string[] = []): Permit => {
  const permit: Permit = { id: `p-${ttlMs}-${Math.random()}`, kind: "release", shas, boot: self.boot, grantedAtMono: monoMs() - (PERMIT_MS - ttlMs), grantedAtWall: Date.now(), by: { ...self } };
  writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 2, permits: [permit], hold: null, copies: [] }));
  return permit;
};
const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const user = (text: string): ResponseInputItem => ({ type: "message", role: "user", content: [{ type: "input_text", text }] }) as ResponseInputItem;
const env = user("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>");
const say = (thread: string, text: string) => gateRequest({ model: "opus", prompt_cache_key: thread, client_metadata: meta, input: [env, user(text)] } as ResponsesRequest);
const route = async (path: string, body: unknown) => {
  const url = new URL(`http://localhost/hygiene/${path}`);
  return (await handleHygieneRoute(new Request(url, { method: "POST", body: JSON.stringify(body) }), url)) ?? new Response(null, { status: 404 });
};
/**
 * Starts a hold behind a release permit open for `ttlMs`: an arming save (W1), or, with
 * `withhold`, a save that newly withholds an image the permit carries (W3; works while armed).
 */
async function hold(ttlMs: number, withhold = false): Promise<{ done: Promise<void>; started: number }> {
  openPermit(ttlMs, withhold ? [SHA] : []);
  const started = Date.now();
  const image = { sha256: SHA, kind: "teeth", verdict: "credited", at: iso(clock - 60_000), slot: `${DAY}/night-teeth` };
  const done = testOnlyRunInternals.serialized(async () => {
    const state = loadState() as GateState;
    testOnlyRunInternals.saveState((withhold ? { ...state, images: [...state.images, image as never] } : { ...state, debts: [...state.debts, penance() as never] }) as GateState);
  });
  const end = Date.now() + 3_000;
  while (!(existsSync(permitsPath(statePath())) && permitFile().hold)) {
    if (Date.now() > end) throw new Error("no hold");
    await Bun.sleep(5);
  }
  return { done, started };
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-timing-"));
  for (const key of ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "HYGIENE_GATE_REMOTE"]) saved[key] = process.env[key];
  delete process.env.HYGIENE_GATE_REMOTE;
});
afterAll(() => {
  setGateDeps({});
  setGymFetcher();
  resetGateCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  run++;
  const dir = join(directory, `state-${run}`);
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(directory, `disabled-${run}`);
  clock = at("04:30");
  setGymFetcher(async () => ({ checkins: [], workouts: [] }));
  setGateDeps({ now: () => clock, wake: async () => "sent", bypassWords: () => "maple river otter", dhash: async () => null, captureTime: async () => null, classify: async () => ({ kind: "none", confidence: 0.9, reason: "x" }) as never });
  put(baseState());
});
afterEach(() => {
  setGateDeps({});
  resetGateCache();
});

test("T-1: no permit: the permit-lock check a save adds is <= 5 ms at p99; a run that does not save never touches the permit file", async () => {
  const path = statePath();
  const times: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t = performance.now();
    expect(tryPermitLock(path)).toBe(true);
    openPermits(readPermits(path));
    releasePermitLock(path);
    times.push(performance.now() - t);
  }
  times.sort((x, y) => x - y);
  expect(times[Math.floor(times.length * 0.99)]!).toBeLessThanOrEqual(5);
  // A decision with nothing to save: no permit file appears.
  await say(A, "hi");
  expect(existsSync(join(process.env.PROXY_STATE_DIR!, "hygiene-permits.json"))).toBe(false);
});

describe("T-2, T-3: with a release permit open, saves that make nothing worse never wait", () => {
  test("T-2: a neutral save (an open debt) is not held", async () => {
    openPermit(5_000);
    const started = Date.now();
    await testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), debts: [{ id: "o", at: iso(clock), skipped: [], items: [], status: "open" } as never] } as GateState));
    expect(Date.now() - started).toBeLessThan(300);
    expect(disk().debts).toHaveLength(1);
  });

  for (const text of ["BYPASS maple river otter", "DELAY", "LATER 21:00"])
    test(`T-3: a disarm (${text}) while armed is not held, and its reply is the baseline's`, async () => {
      clock = at("05:30");
      const baseline = JSON.stringify(await say(A, text));
      put(baseState());
      openPermit(5_000);
      const started = Date.now();
      const reply = JSON.stringify(await say(A, text));
      expect(Date.now() - started).toBeLessThan(300);
      expect(reply).toBe(baseline);
    });
});

test("T-4: a ruling that opens a penance (W1) is answered once its permit closes; with the commit lost, by grant + ttl + 0.5 s", async () => {
  put({ ...baseState(), debts: [{ id: "a", at: iso(at("04:00")), skipped: ["morning teeth"], items: ["morning-teeth"], status: "open" }] });
  openPermit(1_000);
  const started = Date.now();
  const response = await route("debt/a/resolve", { verdict: "unjustified", reason: "skipped it", penance: "brush twice" });
  const took = Date.now() - started;
  expect(response.status).toBe(200);
  expect(took).toBeGreaterThanOrEqual(900);
  expect(took).toBeLessThanOrEqual(1_500);
  expect(disk().debts[0].status).toBe("penance");
});

test("T-5: a Codex decision and a BYPASS queued behind a hold are each answered within the remaining hold + 0.5 s, unchanged", async () => {
  // The baseline is the same decision on the state the hold commits (the penance is on).
  put({ ...baseState(), debts: [penance()] });
  const baseline = JSON.stringify(await say(B, "hi"));
  put(baseState());
  const h = await hold(1_000);
  const t0 = Date.now();
  const [decision, bypass] = await Promise.all([say(B, "hi").then((r) => [r, Date.now() - t0] as const), say(A, "BYPASS maple river otter").then((r) => [r, Date.now() - t0] as const)]);
  await h.done;
  const remaining = 1_000 - (t0 - h.started);
  expect(decision[1]).toBeLessThanOrEqual(remaining + 500);
  expect(bypass[1]).toBeLessThanOrEqual(remaining + 500);
  expect(JSON.stringify(decision[0])).toBe(baseline);
});

test("T-6: a chain: permit requests every 100 ms, an arming save, 5 queued decisions, a second arming save: no grant until the marker clears; each op <= ttl + 2 s", async () => {
  const ttl = 1_500;
  const h = await hold(ttl);
  const markerSeen = Date.now();
  const grants: number[] = [];
  let polling = true;
  const poll = (async () => {
    while (polling) {
      for (const thread of ["c1", "c2", "c3"]) {
        const answer = await permitRequest({ kind: "lookup", thread, members: [], shas: [] });
        if (answer.ok) grants.push(Date.now());
      }
      await Bun.sleep(100);
    }
  })();
  const t0 = Date.now();
  const decisions = Array.from({ length: 5 }, (_, i) => say(i % 2 ? A : B, `hello ${i}`).then(() => Date.now() - t0));
  const second = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), debts: [...loadState().debts, penance("p2") as never] } as GateState)).then(() => Date.now() - t0);
  const times = await Promise.all([...decisions, second]);
  await h.done;
  // The queue has emptied: the marker clears, then grants resume.
  const cleared = Date.now();
  await Bun.sleep(300);
  polling = false;
  await poll;
  expect(grants.filter((t) => t >= markerSeen && t < cleared)).toEqual([]);
  expect(grants.length).toBeGreaterThan(0);
  for (const t of times) expect(t).toBeLessThanOrEqual(ttl + 2_000);
  expect(disk().debts.map((d: { id: string }) => d.id)).toEqual(["p", "p2"]);
}, 20_000);

test("T-9: the checking reply during a hold is answered with no added wait (it takes no lock)", async () => {
  clock = at("05:30");
  put(baseState());
  const h = await hold(1_500, true);
  let reply: unknown;
  let took = 0;
  await whileChecking(statePath(), async () => {
    const t = Date.now();
    reply = await say(B, "is it done?");
    took = Date.now() - t;
  });
  expect(JSON.stringify(reply)).toContain(JSON.stringify(CHECKING_TEXT).slice(1, -1).slice(0, 20));
  expect(took).toBeLessThan(300);
  await h.done;
});

test("T-11: during a hold the event loop never blocks (every 10 ms tick within 50 ms)", async () => {
  const h = await hold(1_500);
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  await h.done;
  clearInterval(timer);
  expect(worst).toBeLessThan(50);
});

test("T-12: a status read during a hold shows the pre-hold state until the rename, then the new one", async () => {
  expect(gateStatus().armed).toBe(false);
  const h = await hold(1_000);
  await Bun.sleep(200);
  expect(gateStatus().armed).toBe(false);
  await h.done;
  expect(gateStatus().armed).toBe(true);
});
