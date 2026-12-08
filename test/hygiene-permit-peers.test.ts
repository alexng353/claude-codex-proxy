/**
 * dhg3 M2, two proxy copies on one state file (design-r5 §4.3, §4.6, E5):
 * - P-8: a permit granted by copy A holds back an arming save in copy B;
 * - P-16: B waits for the state lock while A holds; A's marker stays until B's run ends;
 * - P-16b: B's whole queue (two runs) is covered: no grant in the gap between them, and one
 *   marker id throughout. The follower-hop variant (R through /hygiene/native-gate) and the
 *   chain P-14 come with M3, when the hop exists.
 * This process is copy A; test/fixtures/hygiene-peer.ts `saves` is copy B.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime, type GateState } from "../src/hygiene";
import { loadState, permitClose, permitRequest, resetGateCache, setGateDeps, testOnlyRunInternals } from "../src/hygiene-gate";
import { PERMIT_MS, permitsPath, type Permit, type PermitFile } from "../src/hygiene-permits";
import { monoMs, self } from "../src/hygiene-run";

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
const penance = (id: string) => ({ id, at: iso(clock - 60_000), skipped: [], items: [], status: "penance", ruledAt: iso(clock - 60_000), penance: { description: "x", setAt: iso(clock - 60_000) } });
/** A release permit granted by this copy, open for `ttlMs` more. */
const openPermit = (ttlMs: number): Permit => {
  const permit: Permit = { id: `p-${ttlMs}`, kind: "release", shas: [], boot: self.boot, grantedAtMono: monoMs() - (PERMIT_MS - ttlMs), grantedAtWall: Date.now(), by: { ...self } };
  writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 2, permits: [permit], hold: null, copies: [] }));
  return permit;
};
const lookup = () => permitRequest({ kind: "lookup", members: [], shas: [] });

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
  };
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-permit-peers-"));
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
  setGateDeps({ now: () => clock, wake: async () => "sent", bypassWords: () => "maple river otter" });
  writeFileSync(statePath(), JSON.stringify({ version: 1, startsAt: iso(at("05:00")), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [], notes: [], extraGatedTriggers: [] }));
  resetGateCache();
});
afterEach(async () => {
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
    const a = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), debts: [penance("a1") as never] }));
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
