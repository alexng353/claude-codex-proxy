/**
 * dhg3 M2: the legacy timing rows (design-r5 §17.3, G2, D11). A hold here is an arming
 * save staged behind a release permit written straight into the permit file with a short
 * remaining life (`ttl`), so the bound is that life rather than the full G = 20 s.
 * T-8 and T-13 are in M1's files. dhg3 M3 adds T-7 and T-10, the follower rows: this process is
 * the authority, served on a free port; T-7's follower is `remoteGateRequest` here, T-10's is a
 * second process (test/fixtures/hygiene-peer.ts `ticket`), since a follower refuses the route.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime, type GateState } from "../src/hygiene";
import { CHECKING_TEXT, gateRequest, gateStatus, handleHygieneRoute, loadState, permitRequest, resetGateCache, setGateDeps, testOnlyRunInternals } from "../src/hygiene-gate";
import { PERMIT_MS, permitsPath, readPermits, releasePermitLock, tryPermitLock, openPermits, type Permit, type PermitFile } from "../src/hygiene-permits";
import { monoMs, self, setRunTestHooks } from "../src/hygiene-run";
import { remoteGateRequest } from "../src/hygiene-remote";
import { issueTicket } from "../src/native-delivery";
import { whileChecking } from "../src/hygiene-wake";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";
import { teardown, type Fixture } from "./teardown";
import { acceptance, sampler, type Interval } from "./timing-acceptance";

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
const markerDebt = (id = "p") => ({ id, at: iso(clock - 60_000), skipped: [], items: [], status: "justified", ruledAt: iso(clock - 60_000) });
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
const KEY = "timing-test-key";
/**
 * This thread's run-queue wait so far (ms; /proc/thread-self/schedstat, field 2): time it was
 * ready to run but another task had the CPU; null when it can't be read or parsed. M4: T-1 and
 * T-11 failed at ~40% CPU pressure with the code idle; every overshoot measured was this wait.
 */
function runQueueMs(): number | null {
  try {
    const ns = Number(readFileSync("/proc/thread-self/schedstat", "utf8").split(" ")[1]);
    return Number.isFinite(ns) && ns >= 0 ? ns / 1e6 : null;
  } catch {
    return null;
  }
}
/** Times `fn` with both run-queue reads inside the bracket. */
function timed(fn: () => void): Interval {
  const t = performance.now();
  const q = runQueueMs();
  fn();
  const q2 = runQueueMs();
  const raw = performance.now() - t;
  return { raw, wait: q === null || q2 === null ? null : Math.max(0, q2 - q) };
}
/** Applies a latency row's acceptance; an unverified elapsed criterion is said, never passed silently. */
function expectLatency(row: string, intervals: Interval[], meets: (times: number[]) => boolean): void {
  const verdict = acceptance(intervals, meets);
  if (verdict.elapsed === "unverified") console.warn(`${row}: ${verdict.note}`);
  expect(verdict.ok, `${row}: ${verdict.note}`).toBe(true);
}
/**
 * The order of permit grants and of this process's own marker clears, recorded by the code at
 * their writes under the permit lock (exact, unlike timestamps taken after an answer returns).
 * The test adds "seen" when it has seen the hold marker.
 */
function watchPermitOrder(): Array<"seen" | "grant" | "clear"> {
  const order: Array<"seen" | "grant" | "clear"> = [];
  setRunTestHooks({ markerCleared: () => void order.push("clear"), permitGranted: () => void order.push("grant") });
  return order;
}
/** No grant between the marker being seen and the first clear, and exactly one clear (one epoch). */
function expectOneEpoch(order: Array<"seen" | "grant" | "clear">): void {
  const seen = order.indexOf("seen");
  const clear = order.indexOf("clear");
  expect(seen).toBeGreaterThanOrEqual(0);
  expect(clear).toBeGreaterThan(seen);
  expect(order.slice(seen, clear).filter((e) => e === "grant")).toEqual([]);
  expect(order.filter((e) => e === "clear").length).toBe(1);
}
const sameMarker = (a: PermitFile["hold"], b: PermitFile["hold"]) => !!a && !!b && a.id === b.id;
/**
 * The chain's barrier (r2, Noether M3): a run queued after every run of the chain, held until
 * `release`. While it is pending the queue is not empty, so the marker must stay and a permit
 * must be refused, whatever the earlier runs did.
 */
/**
 * What a row started and must not outlive it (r3): afterEach runs these, newest first, and then
 * waits for this process's queue to drain, before the next row switches the state dir. A row
 * that fails before its own stop (an assertion) is covered the same way.
 */
const fixtures: Fixture[] = [];
/** Permit requests the chain pollers made (r3: a row that ends early must leave none running). */
let pollerRequests = 0;
/** Lookup permit requests every 100 ms on three threads until `stop`; counts the grants. */
function startPoller() {
  let polling = true;
  let grants = 0;
  const run = (async () => {
    while (polling) {
      for (const thread of ["c1", "c2", "c3"]) {
        const answer = await permitRequest({ kind: "lookup", thread, members: [], shas: [] });
        pollerRequests++;
        if (answer.ok) grants++;
      }
      await Bun.sleep(100);
    }
  })();
  const stop = async () => {
    polling = false;
    await run;
  };
  fixtures.push({ label: "poller", signal: () => (polling = false), join: run });
  return { grants: () => grants, stop };
}
async function chainBarrier(chainRuns: number) {
  await until(() => testOnlyRunInternals.queued() >= chainRuns, 10_000, `${chainRuns} queued runs`);
  let release!: () => void;
  let started = false;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const done = testOnlyRunInternals.serialized(async () => {
    started = true;
    await gate;
  });
  const stop = async () => {
    release();
    await done;
  };
  fixtures.push({ label: "barrier", signal: release, join: done });
  return {
    /** Every earlier run has finished and the barrier is running. */
    reached: () => until(() => started && testOnlyRunInternals.queued() === 1, 15_000, "the barrier run"),
    release: stop,
  };
}
async function until(what: () => boolean, ms: number, label: string): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}
const AUTHORITY_ENV = ["PROXY_API_KEY", "HYGIENE_GATE_KEY", "PROXY_NATIVE_ENGINE", "PORT"];
/** Serves this process (the authority) on a free port; `close` restores the environment. */
function authority() {
  const before = Object.fromEntries(AUTHORITY_ENV.map((k) => [k, process.env[k]]));
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request, s) => handleRequest(request, s.requestIP(request)?.address) });
  process.env.PROXY_API_KEY = KEY;
  process.env.HYGIENE_GATE_KEY = "fixture-shared-gate";
  process.env.PROXY_NATIVE_ENGINE = "1";
  // The Host check and the follower's hop both use the configured service PORT.
  process.env.PORT = String(server.port);
  return {
    base: `http://127.0.0.1:${server.port}`,
    port: server.port,
    close: () => {
      server.stop(true);
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}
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
    testOnlyRunInternals.saveState((withhold ? { ...state, images: [...state.images, image as never] } : { ...state, startsAt: iso(at("00:00")), debts: [...state.debts, markerDebt() as never] }) as GateState);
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
afterEach(async () => {
  await teardown(fixtures, {
    drained: () => testOnlyRunInternals.queued() === 0,
    reset: () => {
      setRunTestHooks({});
      setGateDeps({});
      resetGateCache();
    },
  });
});

test("T-1: no permit: the permit-lock check a save adds is <= 5 ms at p99; a run that does not save never touches the permit file", async () => {
  const path = statePath();
  const intervals: Interval[] = [];
  for (let i = 0; i < 200; i++) {
    let locked = false;
    intervals.push(
      timed(() => {
        locked = tryPermitLock(path);
        openPermits(readPermits(path));
        releasePermitLock(path);
      }),
    );
    expect(locked).toBe(true);
  }
  const p99 = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.min(xs.length - 1, Math.floor(xs.length * 0.99))]!;
  expectLatency("T-1", intervals, (times) => p99(times) <= 5);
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

test("T-4: an unskip that arms the gate (W1) is answered once its permit closes; with the commit lost, by grant + ttl + 0.5 s", async () => {
  clock = at("05:30");
  put({ ...baseState(), skips: [{ day: DAY, item: "morning-teeth", by: "test", reason: "ill", at: iso(clock) }] });
  openPermit(1_000);
  const started = Date.now();
  const response = await route("unskip", { target: `${DAY}/morning-teeth`, by: "test" });
  const took = Date.now() - started;
  expect(response.status).toBe(200);
  expect(took).toBeGreaterThanOrEqual(900);
  expect(took).toBeLessThanOrEqual(1_500);
  expect(disk().skips).toHaveLength(0);
});

test("T-5: a Codex decision and a BYPASS queued behind a hold are each answered within the remaining hold + 0.5 s, unchanged", async () => {
  // The baseline is the same decision on the state the hold commits (last night’s photos are overdue).
  put({ ...baseState(), startsAt: iso(at("00:00")), debts: [markerDebt()] });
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
  const order = watchPermitOrder();
  const h = await hold(ttl);
  const marker = permitFile().hold;
  order.push("seen");
  const poller = startPoller();
  const t0 = Date.now();
  const decisions = Array.from({ length: 5 }, (_, i) => say(i % 2 ? A : B, `hello ${i}`).then(() => Date.now() - t0));
  const second = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [...loadState().debts, markerDebt("p2") as never] } as GateState)).then(() => Date.now() - t0);
  // The hold, 5 decisions and the second save are queued; the barrier goes after them.
  const barrier = await chainBarrier(7);
  await barrier.reached();
  // Every run of the chain has finished, but the queue is not empty: the same marker, no grant.
  expect(await permitRequest({ kind: "lookup", thread: "c9", members: [], shas: [] })).toMatchObject({ ok: false, reason: "busy" });
  expect(sameMarker(permitFile().hold, marker)).toBe(true);
  await barrier.release();
  const times = await Promise.all([...decisions, second]);
  await h.done;
  // The queue has emptied: the marker clears, then grants resume.
  await until(() => order.includes("clear"), 5_000, "the marker clear");
  expect(await permitRequest({ kind: "lookup", thread: "c9", members: [], shas: [] })).toMatchObject({ ok: true });
  await Bun.sleep(300);
  await poller.stop();
  // One epoch: no grant written between the marker being seen and its one clear.
  expectOneEpoch(order);
  expect(poller.grants()).toBeGreaterThan(0);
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

test("T-11: during a hold the event loop never blocks (every 10 ms tick within 50 ms, from before the arming save through the hold's end)", async () => {
  const s = sampler(() => performance.now(), runQueueMs);
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    s.sample();
  }, 10);
  try {
    // Started before the hold (r3, Nietzsche N-M1): the arming save, its marker write and anything
    // synchronous right after it are inside the measured span.
    const h = await hold(1_500);
    await h.done;
    // The interval the hold ended in (its final staged commit), which no tick may have closed.
    s.sample();
  } finally {
    // r3b (Galileo L1): a failed hold must not leave the sampler ticking into the next row.
    clearInterval(timer);
  }
  // r3b (Galileo L2): the span covers the hold (its 1.5 s ttl) and real ticks sampled it, not
  // only the final manual sample.
  expect(s.span()).toBeGreaterThanOrEqual(1_000);
  expect(ticks).toBeGreaterThanOrEqual(50);
  expect(s.intervals).toHaveLength(ticks + 1);
  expectLatency("T-11", s.intervals, (times) => times.every((t) => t < 50));
});

test("T-12: a status read during a hold shows the pre-hold state until the rename, then the new one", async () => {
  expect(gateStatus().armed).toBe(false);
  const h = await hold(1_000);
  await Bun.sleep(200);
  expect(gateStatus().armed).toBe(false);
  await h.done;
  expect(gateStatus().armed).toBe(true);
});

test("T-7: T-6 with the Codex decisions sent by a follower through /hygiene/native-gate: each <= ttl + 2 s, none through the outage path", async () => {
  const auth = authority();
  try {
    const ttl = 1_500;
    const order = watchPermitOrder();
    const h = await hold(ttl);
    const marker = permitFile().hold;
    order.push("seen");
    const poller = startPoller();
    const t0 = Date.now();
    const follow = (thread: string, text: string) =>
      remoteGateRequest(auth.base, { model: "opus", prompt_cache_key: thread, client_metadata: meta, input: [env, user(text)] } as ResponsesRequest, true);
    const decisions = Array.from({ length: 5 }, (_, i) => follow(i % 2 ? A : B, `hello ${i}`).then((d) => [d, Date.now() - t0] as const));
    const second = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [...loadState().debts, markerDebt("p2") as never] } as GateState)).then(() => Date.now() - t0);
    // The follower's decisions reach this authority over HTTP; the barrier goes after all of them.
    const barrier = await chainBarrier(7);
    await barrier.reached();
    expect(await permitRequest({ kind: "lookup", thread: "c9", members: [], shas: [] })).toMatchObject({ ok: false, reason: "busy" });
    expect(sameMarker(permitFile().hold, marker)).toBe(true);
    await barrier.release();
    const answers = await Promise.all(decisions);
    const times = [...answers.map(([, t]) => t), await second];
    await h.done;
    await until(() => order.includes("clear"), 5_000, "the marker clear");
    expect(await permitRequest({ kind: "lookup", thread: "c9", members: [], shas: [] })).toMatchObject({ ok: true });
    await Bun.sleep(300);
    await poller.stop();
    // Every follower decision came from the authority: none was an outage forward (null here).
    for (const [decision] of answers) {
      expect(decision).not.toBeNull();
      expect(decision).toMatchObject({ action: "respond" }); // armed by the held save: each is held
      expect((decision as { gateUnavailable?: boolean }).gateUnavailable).toBeUndefined();
    }
    expectOneEpoch(order);
    for (const t of times) expect(t).toBeLessThanOrEqual(ttl + 2_000);
    expect(disk().debts.map((d: { id: string }) => d.id)).toEqual(["p", "p2"]);
  } finally {
    auth.close();
  }
}, 20_000);

test("T-10: a follower's outage ticket during a hold is answered < 3 s and acknowledged", async () => {
  const auth = authority();
  const follower = join(directory, `follower-${run}`);
  mkdirSync(follower, { recursive: true });
  const ready = join(follower, "ticket.ready");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const key = "t10-outage-key";
    const ticket = issueTicket([key])!;
    const h = await hold(4_000);
    child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "hygiene-peer.ts"), "ticket"], {
      env: {
        ...process.env,
        PEER_CLOCK_MS: String(clock),
        PEER_READY: ready,
        PEER_BASE: auth.base,
        PEER_TICKET: ticket,
        PEER_KEY: key,
        HYGIENE_GATE_REMOTE: auth.base,
        PROXY_STATE_DIR: follower,
        HYGIENE_GATE_STATE: join(follower, "hygiene-gate.json"),
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    const end = Date.now() + 10_000;
    while (!existsSync(ready)) {
      if (Date.now() > end) throw new Error("no ticket answer");
      await Bun.sleep(10);
    }
    const answer = JSON.parse(readFileSync(ready, "utf8")) as { ok: boolean; ms: number };
    // Answered while the hold still stands: the route does not wait for the gate's queue.
    expect(permitFile().hold).not.toBeNull();
    expect(answer.ok).toBe(true);
    expect(answer.ms).toBeLessThan(3_000);
    await h.done;
  } finally {
    child?.kill("SIGKILL");
    await child?.exited;
    auth.close();
  }
}, 20_000);

// r3 (Nietzsche N-M2, Carson L2): a T-6/T-7 row that ends early, as a failed assertion does, leaves
// its poller and barrier behind; afterEach must stop and await both before the next row's state dir.
let leftover: { requests: number } | null = null;
test("cleanup A: a chain row that ends early (as a failed assertion does) without stopping its poller or barrier", async () => {
  startPoller();
  await hold(1_000);
  await chainBarrier(1);
  await Bun.sleep(150);
  leftover = { requests: pollerRequests };
  expect(leftover.requests).toBeGreaterThan(0);
});
test("cleanup B: the next row sees nothing the early-ended row started still running (no poller request, empty queue)", async () => {
  expect(leftover).not.toBeNull();
  const before = pollerRequests;
  await Bun.sleep(350);
  expect(pollerRequests).toBe(before);
  expect(testOnlyRunInternals.queued()).toBe(0);
});
