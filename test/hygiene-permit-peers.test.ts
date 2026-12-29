/**
 * dhg3 M2, two proxy copies on one state file (design-r5 §4.3, §4.6, E5):
 * - P-8: a permit granted by copy A holds back an arming save in copy B;
 * - P-16: B waits for the state lock while A holds; A's marker stays until B's run ends;
 * - P-16b: B's whole queue (two runs) is covered: no grant in the gap between them, and one
 *   marker id throughout.
 * dhg3 M3 (the follower hop exists):
 * - P-16b R: B's queue is X, R (a follower's decision through B's `/hygiene/native-gate`), Y;
 * - P-14: the chain in one copy: three agy permits whose commits are lost, a permit request every
 *   100 ms, an arming save, then five queued Codex decisions, one a follower's.
 * This process is copy A; test/fixtures/hygiene-peer.ts `saves` is copy B.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { handleRequest } from "../src/app";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime, type GateState } from "../src/hygiene";
import { gateRequest, loadState, permitClose, permitRequest, resetGateCache, setGateDeps, testOnlyRunInternals } from "../src/hygiene-gate";
import { PERMIT_MS, permitsPath, type Permit, type PermitFile } from "../src/hygiene-permits";
import { remoteGateRequest } from "../src/hygiene-remote";
import { monoMs, self } from "../src/hygiene-run";
import type { ResponsesRequest } from "../src/types";

const DAY = "2026-10-08";
const at = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return zonedTime(DAY, h * 60 + m);
};
const iso = (ms: number) => new Date(ms).toISOString();
const PEER = join(import.meta.dir, "fixtures", "hygiene-peer.ts");

let directory = "";
let run = 0;
let clock = at("04:30");
const saved: Record<string, string | undefined> = {};
/** Every peer this file started; killed after each test, so a failed row leaves none behind. */
const children: Array<ReturnType<typeof Bun.spawn>> = [];
const statePath = () => process.env.HYGIENE_GATE_STATE!;
const disk = (): GateState & Record<string, any> => JSON.parse(readFileSync(statePath(), "utf8"));
const permitFile = (): PermitFile => JSON.parse(readFileSync(permitsPath(statePath()), "utf8"));
const markerDebt = (id: string) => ({ id, at: iso(clock - 60_000), skipped: [], items: [], status: "justified", ruledAt: iso(clock - 60_000) });
/** A release permit granted by this copy, open for `ttlMs` more. */
const openPermit = (ttlMs: number): Permit => {
  const permit: Permit = { id: `p-${ttlMs}`, kind: "release", shas: [], boot: self.boot, grantedAtMono: monoMs() - (PERMIT_MS - ttlMs), grantedAtWall: Date.now(), by: { ...self } };
  writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 2, permits: [permit], hold: null, copies: [] }));
  return permit;
};
const lookup = () => permitRequest({ kind: "lookup", members: [], shas: [] });
const KEY = "permit-peers-key";
const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const envItem = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>" }] };
const codexTurn = (thread: string, part: unknown) =>
  ({ model: "opus", prompt_cache_key: thread, client_metadata: meta, input: [envItem, { type: "message", role: "user", content: [part] }] }) as unknown as ResponsesRequest;
const text = (t: string) => ({ type: "input_text", text: t });
const photo = (name: string) => ({ type: "input_image", image_url: `data:image/jpeg;base64,${Buffer.from(`\xff\xd8\xff${name}`, "latin1").toString("base64")}`, detail: "auto" });
const chat = (n: number) => `0c0ffee0-0000-7000-8000-${String(n).padStart(12, "0")}`;

/**
 * Watches the permit file every 100 ms with a lookup permit request, as agy chats would: counts
 * grants and collects every marker id it saw. `stop` ends it.
 */
const watchers: Array<() => Promise<void>> = [];
function watcher() {
  let on = true;
  const ids = new Set<string>();
  /** Each grant: its time, and how many runs this copy had queued then. */
  const grants: Array<{ at: number; queued: number }> = [];
  const done = (async () => {
    while (on) {
      const hold = permitFile().hold;
      if (hold) ids.add(hold.id);
      const answer = await lookup();
      if (answer.ok) {
        grants.push({ at: Date.now(), queued: testOnlyRunInternals.queued() });
        await permitClose(answer.permit!);
      }
      await Bun.sleep(100);
    }
  })();
  const stop = async () => ((on = false), await done);
  watchers.push(stop);
  return { ids, grants, stop };
}

async function until(what: () => boolean, ms = 10_000, label = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}
function peer(extra: Record<string, string>) {
  const tag = `saves-${Math.random().toString(16).slice(2)}`;
  const ready = join(dirname(statePath()), `${tag}.ready`);
  const resume = join(dirname(statePath()), `${tag}.resume`);
  const child = Bun.spawn([process.execPath, PEER, "saves"], {
    env: { ...process.env, PEER_CLOCK_MS: String(clock), PEER_READY: ready, PEER_RESUME: resume, ...extra },
    stdout: "ignore",
    stderr: "ignore",
  });
  children.push(child);
  return {
    child,
    paused: (k: number) => until(() => existsSync(`${ready}.${k}`), 10_000, `peer save ${k}`),
    resume: (k: number) => writeFileSync(`${resume}.${k}`, ""),
    done: () => until(() => existsSync(ready), 15_000, "peer done"),
    drained: () => Number(readFileSync(`${ready}.drained`, "utf8")),
    port: async () => {
      await until(() => existsSync(`${ready}.port`), 10_000, "peer port");
      return Number(readFileSync(`${ready}.port`, "utf8"));
    },
  };
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-permit-peers-"));
  for (const key of ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "HYGIENE_GATE_REMOTE", "PROXY_API_KEY", "HYGIENE_GATE_KEY", "PROXY_NATIVE_ENGINE", "PORT"]) saved[key] = process.env[key];
  delete process.env.HYGIENE_GATE_REMOTE;
  process.env.PROXY_API_KEY = KEY;
  process.env.HYGIENE_GATE_KEY = "fixture-shared-gate";
  process.env.PROXY_NATIVE_ENGINE = "1";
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
  setGateDeps({ now: () => clock, wake: async () => "sent", bypassWords: () => "maple river otter" });
  writeFileSync(statePath(), JSON.stringify({ version: 1, startsAt: iso(at("05:00")), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [], notes: [], extraGatedTriggers: [] }));
  resetGateCache();
});
afterEach(async () => {
  for (const stop of watchers.splice(0)) await stop();
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  setGateDeps({});
  resetGateCache();
});

test("P-8: a release permit granted by copy A holds back copy B's arming save until it closes", async () => {
  const granted = await permitRequest({ kind: "release", thread: "t1", members: [], shas: [] });
  if (!granted.ok) throw new Error("not granted");
  const b = peer({ PEER_SAVES: "1" });
  await Bun.sleep(600);
  expect(disk().debts).toHaveLength(0); // B's save is staged, waiting on A's permit
  expect(permitFile().hold?.pid).toBe(b.child.pid); // B's marker
  expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
  await permitClose(granted.permit!);
  await b.done();
  expect(await b.child.exited).toBe(0);
  expect(disk().debts.map((d: { id: string }) => d.id)).toEqual(["b1"]);
}, 30_000);

for (const saves of [1, 2])
  test(`P-16${saves === 2 ? "b" : ""}: B waits on the state lock while A holds; A's marker outlives B's ${saves === 2 ? "whole queue (two runs)" : "run"}; no grant until then`, async () => {
    openPermit(1_500);
    // A: an arming save staged behind the open permit (epoch E1 starts).
    const epochStart = Date.now();
    const a = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [markerDebt("a1") as never] }));
    await until(() => permitFile().hold?.pid === process.pid, 5_000, "A's marker");
    const markerId = permitFile().hold!.id;
    // B: queues its runs; the first fails tryLock on the state lock, so B registers.
    const b = peer({ PEER_SAVES: String(saves), PEER_PAUSE: "save" });
    await until(() => permitFile().copies.some((c) => c.pid === b.child.pid), 5_000, "B registered");
    await a; // the permit expired, A renamed, and A's queue emptied
    expect(Date.now() - epochStart).toBeLessThan(PERMIT_MS);
    for (let k = 1; k <= saves; k++) {
      await b.paused(k); // B holds the state lock now, inside run k
      const file = permitFile();
      expect(file.hold?.id).toBe(markerId); // one marker, A's, now idle
      expect(file.hold?.holderIdle).toBe(true);
      expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
      b.resume(k);
    }
    await b.done();
    expect(await b.child.exited).toBe(0);
    // B's queue is empty: it unregistered and, A being idle, cleared the marker.
    expect(permitFile().hold).toBeNull();
    expect((await lookup()).ok).toBe(true);
    expect(disk().debts.map((d: { id: string }) => d.id)).toEqual(["a1", ...Array.from({ length: saves }, (_, i) => `b${i + 1}`)]);
  }, 30_000);

test("P-16b R: B's queue X, R (a follower's /hygiene/native-gate decision), Y is one epoch: no grant until it empties; Y within E1 + G; R's hold within G + 0.5 s; one marker id", async () => {
  openPermit(1_500);
  // A: an arming save staged behind the open permit (epoch E1 starts).
  const epochStart = Date.now();
  const a = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [markerDebt("a1") as never] }));
  await until(() => permitFile().hold?.pid === process.pid, 5_000, "A's marker");
  const markerId = permitFile().hold!.id;
  const watch = watcher();
  // B: X waits on the state lock (B registers); then R arrives through B's native-gate, then Y.
  const b = peer({ PEER_SERVE: "1", PEER_PAUSE: "save" });
  await until(() => permitFile().copies.some((c) => c.pid === b.child.pid), 5_000, "B registered");
  const port = await b.port();
  process.env.PORT = String(port);
  const sent = Date.now();
  let answeredAt = 0;
  const r = remoteGateRequest(`http://127.0.0.1:${port}`, codexTurn(chat(9), text("hello")), true).then((decision) => ((answeredAt = Date.now()), decision));
  await a;
  await b.paused(1); // X holds B's state lock; R and Y wait behind it
  expect(answeredAt).toBe(0);
  expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
  b.resume(1);
  // Y: R's run has ended (its hold is on disk); its answer flushes once B's loop runs again,
  // since the pause blocks it.
  await b.paused(2);
  const held = JSON.parse(readFileSync(join(dirname(statePath()), "hygiene-held.json"), "utf8")).held as Array<{ thread: string }>;
  expect(held.map((h) => h.thread)).toEqual([chat(9)]);
  expect(await lookup()).toMatchObject({ ok: false, reason: "busy" }); // the X→R→Y gaps are covered
  b.resume(2);
  await r;
  await b.done();
  expect(await b.child.exited).toBe(0);
  const ended = b.drained();
  await watch.stop();
  expect(watch.grants.filter((g) => g.at < ended)).toEqual([]);
  expect([...watch.ids]).toEqual([markerId]);
  expect(ended - epochStart).toBeLessThan(PERMIT_MS);
  expect(answeredAt - sent).toBeLessThan(PERMIT_MS + 500);
  expect(await r).toMatchObject({ action: "respond" }); // armed by a1: R is held
  expect(permitFile().hold).toBeNull();
  expect(disk().debts.map((d: { id: string }) => d.id)).toEqual(["a1", "b1", "b2"]);
}, 30_000);

test("P-14: three lost agy permits, a request every 100 ms, an arming save and five queued Codex decisions (one a follower's): all answered within baseline + G + 2 s, no grant during the epoch", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request, s) => handleRequest(request, s.requestIP(request)?.address) });
  process.env.PORT = String(server.port);
  let classified = 0;
  setGateDeps({
    now: () => clock,
    wake: async () => "sent",
    bypassWords: () => "maple river otter",
    // Each photo check takes 300 ms off the event loop: the queue stays busy after the commit.
    classify: async () => (classified++, await Bun.sleep(300), { kind: "none", confidence: 0.9, reason: "no person" }) as never,
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
    archive: () => "/dev/null",
    archiveRejected: (() => "/dev/null") as never,
  });
  const fresh = () => {
    writeFileSync(statePath(), JSON.stringify({ version: 1, startsAt: iso(at("05:00")), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [], notes: [], extraGatedTriggers: [] }));
    rmSync(permitsPath(statePath()), { force: true });
    rmSync(join(dirname(statePath()), "hygiene-held.json"), { force: true });
    resetGateCache();
  };
  /** The arming save, then five decisions queued behind it; each answer's time from the start. */
  const chain = async (round: number) => {
    const start = Date.now();
    const timed = <T>(p: Promise<T>) => p.then(() => Date.now() - start);
    const save = timed(testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [markerDebt(`a${round}`) as never] })));
    const decisions = [
      ...[1, 2, 3, 4].map((n) => timed(gateRequest(codexTurn(chat(round * 10 + n), photo(`p${round}-${n}`))))),
      timed(remoteGateRequest(`http://127.0.0.1:${server.port}`, codexTurn(chat(round * 10 + 5), text("hello")), true)),
    ];
    return [await save, ...(await Promise.all(decisions))];
  };
  try {
    // Positive control (T-1): no permits.
    fresh();
    const baseline = Math.max(...(await chain(1)));
    expect(classified).toBe(4);
    fresh();
    for (const n of [1, 2, 3]) expect((await permitRequest({ kind: "release", thread: chat(90 + n), members: [], shas: [] })).ok).toBe(true);
    const running = chain(2);
    await until(() => permitFile().hold !== null, 5_000, "the arming save's marker");
    const watch = watcher();
    const times = await running;
    await watch.stop();
    expect(classified).toBe(8);
    for (const t of times) expect(t).toBeLessThanOrEqual(baseline + PERMIT_MS + 2_000);
    // The save waited for the lost permits (G), and nothing was granted until the queue emptied.
    expect(times[0]).toBeGreaterThan(PERMIT_MS - 2_000);
    expect(watch.grants.filter((g) => g.queued > 0)).toEqual([]);
    expect(watch.ids.size).toBe(1);
    expect((await lookup()).ok).toBe(true);
  } finally {
    server.stop(true);
  }
}, 60_000);
