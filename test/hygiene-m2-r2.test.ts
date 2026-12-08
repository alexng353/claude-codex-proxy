/**
 * dhg3 M2 review round 1 (m2-r1-lane-confirmations.md), each written red first:
 * - Parfit H2: the permit route decides at the time it holds the permit lock, not before its wait;
 * - Parfit H1: covers match across versions, both ways (an old copy names holds `@at` only);
 * - Parfit M1 / Boole L1: a dead registered copy no longer keeps an idle holder's marker busy;
 * - Boole M1: an emptied queue always ends the epoch, so a later marker is not born past the cap;
 * - Boole L4: the live case, two copies and no permit, leaves the permit file clean.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime, type GateState } from "../src/hygiene";
import { flushWakes, gateRequest, loadState, permitProbe, permitRequest, resetGateCache, setGateDeps, testOnlyRunInternals } from "../src/hygiene-gate";
import { ensureMarker, MARKER_CAP_MS, PERMIT_MS, permitsPath, type Permit, type PermitFile } from "../src/hygiene-permits";
import { monoMs, processStart, self } from "../src/hygiene-run";
import { holdMessage } from "../src/hygiene-wake";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const DAY = "2026-10-08";
const at = (time: string, day = DAY) => {
  const [h, m, s = 0] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m) + s * 1000;
};
const iso = (ms: number) => new Date(ms).toISOString();
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const C = "01a15cc2-0000-7000-8000-00000000000c";
const PEER = join(import.meta.dir, "fixtures", "hygiene-peer.ts");
const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });

let directory = "";
let run = 0;
let clock = at("04:30");
let verdict = { kind: "none", confidence: 0.9, reason: "no person" };
let wakes: Array<{ id: string; thread: string; text: string }> = [];
const children: Array<ReturnType<typeof Bun.spawn>> = [];
const saved: Record<string, string | undefined> = {};

const statePath = () => process.env.HYGIENE_GATE_STATE!;
const stateDir = () => dirname(statePath());
const disk = (): GateState & Record<string, any> => JSON.parse(readFileSync(statePath(), "utf8"));
const store = (): { held: Array<Record<string, any>>; wakes: Array<Record<string, any>> } => JSON.parse(readFileSync(join(stateDir(), "hygiene-held.json"), "utf8"));
const permitFile = (): PermitFile => JSON.parse(readFileSync(permitsPath(statePath()), "utf8"));
const writePermitFile = (file: Partial<PermitFile>) => writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 2, permits: [], hold: null, copies: [], ...file }));
const put = (state: unknown) => {
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
};
const baseState = () => ({ version: 1, startsAt: iso(at("05:00")), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [] as unknown[], notes: [] as unknown[], extraGatedTriggers: [] });
const penance = (id = "p") => ({ id, at: iso(clock - 60_000), skipped: [], items: [], status: "penance", ruledAt: iso(clock - 60_000), penance: { description: "x", setAt: iso(clock - 60_000) } });
const release = () => permitRequest({ kind: "release", thread: "t1", members: [], shas: [] });
const lookup = () => permitRequest({ kind: "lookup", members: [], shas: [] });
const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const text = (t: string) => ({ type: "input_text", text: t });
const photo = (name: string) => ({ type: "input_image", image_url: `data:image/jpeg;base64,${Buffer.from(name).toString("base64")}`, detail: "auto" });
const user = (...content: unknown[]): ResponseInputItem => ({ type: "message", role: "user", content }) as ResponseInputItem;
const assistant = (t: string): ResponseInputItem => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: t }] }) as ResponseInputItem;
const env = user(text("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"));
const request = (thread: string, ...input: ResponseInputItem[]) => ({ model: "opus", prompt_cache_key: thread, client_metadata: meta, input: [env, ...input] }) as ResponsesRequest;

async function until(what: () => boolean, ms = 10_000, label = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}
/** The permit lock taken from another open file, as a peer copy holds it. */
function holdPermitLock(): number {
  mkdirSync(stateDir(), { recursive: true });
  const fd = openSync(join(stateDir(), "hygiene-permits.lock"), constants.O_RDWR | constants.O_CREAT, 0o600);
  expect(libc.symbols.flock(fd, 2 | 4)).toBe(0);
  return fd;
}
/** A live process (sleep) and its identity, for a copy or marker another copy owns. */
function liveOther() {
  const child = Bun.spawn(["sleep", "60"]);
  children.push(child);
  return { child, id: { boot: self.boot, pid: child.pid, start: processStart(child.pid)! } };
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-m2-r2-"));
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
  wakes = [];
  verdict = { kind: "none", confidence: 0.9, reason: "no person" };
  setGymFetcher(async () => ({ checkins: [], workouts: [] }));
  setGateDeps({
    now: () => clock,
    baseUrl: "http://127.0.0.1:3456",
    bypassWords: () => "maple river otter",
    wake: async (w) => (wakes.push(w), "sent"),
    classify: async () => verdict as never,
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
  });
  put(baseState());
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  await flushWakes();
  setGateDeps({});
  resetGateCache();
});

// ---- Parfit H2 ----

describe("Parfit H2: the decision time is read once the permit lock is held", () => {
  test("a 3 s wait for the lock from 04:59:39 carries the request inside 05:00's window: refused `boundary`", async () => {
    clock = at("04:59:39");
    const fd = holdPermitLock();
    const answer = release();
    await Bun.sleep(100);
    clock = at("04:59:42"); // the wait took 3 s
    closeSync(fd);
    expect(await answer).toMatchObject({ ok: false, reason: "boundary", retryAtMs: at("05:00") + 1_000 });
  });

  test("control: no wait at 04:59:39 (21 s before 05:00): granted", async () => {
    clock = at("04:59:39");
    expect((await release()).ok).toBe(true);
  });

  test("the probe reports the time it held the lock", async () => {
    clock = at("04:59:39");
    const fd = holdPermitLock();
    const answer = permitProbe();
    await Bun.sleep(100);
    clock = at("04:59:42");
    closeSync(fd);
    expect((await answer).gate.authorityNowMs).toBe(at("04:59:42"));
  });
});

// ---- Parfit H1 ----

describe("Parfit H1: covers across versions (an old copy names a hold `thread/key@at` only)", () => {
  test("an old copy's `@at` cover drops an id-bearing hold left in the store (its store write failed): no second delivery", async () => {
    const when = iso(at("04:20"));
    writeFileSync(join(stateDir(), "hygiene-held.json"), JSON.stringify({ held: [{ thread: A, key: "k1", at: when, id: "0b8c7e3a-id-one", text: "go", attachments: 0 }], wakes: [] }));
    // The old copy noted it in A (its cover is `@at`), then failed to remove it from the store.
    put({ ...baseState(), notes: [{ thread: A, key: "k9", debtId: `held:${at("04:25")}`, text: "held note", covers: [`${A}/k1@${when}`] }] });
    await flushWakes();
    expect(store().held).toHaveLength(0);
    // The next release has nothing for A.
    await gateRequest(request(C, user(text("hello from C"))));
    await flushWakes();
    expect(wakes.filter((w) => w.thread === A)).toHaveLength(0);
  });

  test("a note this copy writes is matched by an old copy too: its covers name each hold `thread/key@at` as well", async () => {
    clock = at("05:30");
    expect((await gateRequest(request(A, user(text("go"))))).action).toBe("respond");
    const hold = store().held[0]!;
    expect(hold.id).toBeDefined();
    clock = at("05:40");
    verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
    expect(JSON.stringify(await gateRequest(request(A, user(text("go")), assistant("locked"), user(photo("teeth-1")))))).toContain("hygiene-gate-note");
    const note = disk().notes.find((n: { covers?: string[] }) => n.covers?.length) as { covers: string[] } | undefined;
    expect(note).toBeDefined();
    // 2bd413d's matcher, verbatim: the set of every note's covers against `thread/key@at`.
    const oldCovered = new Set<string>(note!.covers);
    expect(oldCovered.has(`${hold.thread}/${hold.key}@${hold.at}`)).toBe(true);
  });

  test("B-H2 still holds with both names written: a new hold of the same key at the same instant is not swallowed", async () => {
    clock = at("05:30");
    expect((await gateRequest(request(A, user(text("go"))))).action).toBe("respond");
    const first = store().held[0] as { key: string; at: string };
    clock = at("05:40");
    verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
    await gateRequest(request(A, user(text("go")), assistant("locked"), user(photo("teeth-1"))));
    holdMessage(statePath(), { thread: A, key: first.key, at: first.at, text: "go again", attachments: 0 });
    await flushWakes();
    expect(store().held.map((h) => h.text)).toEqual(["go again"]);
  });

  test("an old copy's `@at` cover swallows neither of two current holds that share that name (a clock step back)", async () => {
    const when = iso(at("04:20"));
    writeFileSync(
      join(stateDir(), "hygiene-held.json"),
      JSON.stringify({
        held: [
          { thread: A, key: "k1", at: when, id: "id-noted-by-old", text: "go", attachments: 0 },
          { thread: A, key: "k1", at: when, id: "id-held-later", text: "go again", attachments: 0 },
        ],
        wakes: [],
      }),
    );
    put({ ...baseState(), notes: [{ thread: A, key: "k9", debtId: `held:${at("04:25")}`, text: "held note", covers: [`${A}/k1@${when}`] }] });
    await flushWakes();
    // Which one the old note meant is unknowable: both stay (a repeat), neither is lost.
    expect(store().held.map((h) => h.text)).toEqual(["go", "go again"]);
  });
});

// ---- Parfit M1 / Boole L1 ----

test("Parfit M1: an idle holder's marker kept only for a registered copy clears once that copy is dead", async () => {
  const b = liveOther();
  const mono = monoMs();
  writePermitFile({
    hold: { ...self, id: "m", sinceMono: mono, heartbeatMono: mono, phase: "draining", holderIdle: true },
    copies: [{ ...b.id, sinceMono: mono, heartbeatMono: mono }],
  });
  expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
  b.child.kill("SIGKILL");
  await b.child.exited;
  expect((await lookup()).ok).toBe(true);
  expect(permitFile().hold).toBeNull();
  expect(permitFile().copies).toHaveLength(0);
});

test("Parfit M1 control: a busy holder (not idle) keeps its marker when the copy dies", async () => {
  const b = liveOther();
  const mono = monoMs();
  writePermitFile({ hold: { ...self, id: "m", sinceMono: mono, heartbeatMono: mono, phase: "holding", holderIdle: false }, copies: [{ ...b.id, sinceMono: mono, heartbeatMono: mono }] });
  b.child.kill("SIGKILL");
  await b.child.exited;
  expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
});

// ---- Boole M1 ----

test("Boole M1: after an epoch whose marker the cap removed, the next hold's marker is live (busy), not born past the cap", async () => {
  // An epoch that began over 600 s ago, whose marker the route has already removed.
  ensureMarker({ v: 2, permits: [], hold: null, copies: [] }, monoMs() - MARKER_CAP_MS - 1_000);
  // This copy's queue drains with no marker and no heartbeat running.
  await testOnlyRunInternals.serialized(async () => {});
  await Bun.sleep(50);
  // A new hold: an arming save behind an open release permit.
  const permit: Permit = { id: "p1", kind: "release", shas: [], boot: self.boot, grantedAtMono: monoMs() - (PERMIT_MS - 1_000), grantedAtWall: Date.now(), by: { ...self } };
  writePermitFile({ permits: [permit] });
  const save = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), debts: [penance() as never] } as GateState));
  try {
    await until(() => !!permitFile().hold, 3_000, "the marker");
    expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
  } finally {
    await save; // never let this save land in the next test's state
  }
});

// ---- Boole L4: the live case ----

test("Boole L4: two copies, no permit, both runs end: the permit file is clean (no marker, no copies)", async () => {
  let finish!: () => void;
  let holding = false;
  const a = testOnlyRunInternals.serialized(() => {
    holding = true;
    return new Promise<void>((resolve) => (finish = resolve));
  });
  await until(() => holding, 10_000, "A inside its run (holding the state lock)");
  const tag = `l4-${Math.random().toString(16).slice(2)}`;
  const ready = join(stateDir(), `${tag}.ready`);
  const b = Bun.spawn([process.execPath, PEER, "saves"], {
    env: { ...process.env, PEER_CLOCK_MS: String(clock), PEER_READY: ready, PEER_RESUME: join(stateDir(), `${tag}.resume`), PEER_SAVES: "1" },
    stdout: "ignore",
    stderr: "ignore",
  });
  children.push(b);
  await until(() => existsSync(permitsPath(statePath())) && permitFile().copies.some((c) => c.pid === b.pid), 5_000, "B registered");
  finish();
  await a;
  await until(() => existsSync(ready), 10_000, "B done");
  expect(await b.exited).toBe(0);
  await Bun.sleep(50);
  const file = permitFile();
  expect(file.hold).toBeNull();
  expect(file.copies).toEqual([]);
  expect(file.permits).toEqual([]);
  expect(disk().debts.map((d: { id: string }) => d.id)).toEqual(["b1"]);
}, 30_000);
