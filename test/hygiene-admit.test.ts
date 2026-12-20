/**
 * dhg3 M3: the admit route (design-r5 §3.2 A1-A8, §3.4, §6.3, §7, §9.1, §16).
 * Rows: A-1, A-3 (proxy), A-6 (proxy), A-9, A-11, K-1 … K-5, I-4, I-5, I-6, and the
 * route's placement before `handleNativeRoute` (§1.1).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime } from "../src/hygiene";
import { admitImage, admitRequest, daemonHeldPath, imageDir, setImageStoreLimitsForTests, type AdmitBody } from "../src/hygiene-admit";
import { AdmitAmbiguous, CHECKING_TEXT, flushWakes, gateRequest, reapply, resetGateCache, setGateDeps, submitProof } from "../src/hygiene-gate";
import { setRunTestHooks } from "../src/hygiene-run";
import { holdDaemon } from "../src/hygiene-daemon-held";
import { registerAskDenial } from "../src/hygiene-ask-index";
import { whileChecking } from "../src/hygiene-wake";
import type { ResponsesRequest } from "../src/types";

const DAY = "2026-10-08";
const at = (h: number, m: number, day = DAY) => zonedTime(day, h * 60 + m);
const iso = (ms: number) => new Date(ms).toISOString();
const T = "01a10494-b499-7af3-986b-3c30d8c94b91";
const ENGINE = "0c0ffee0-0000-7000-8000-000000000001";
const RELAY = "01a0fa23-38a5-7ae3-8afa-ff89f646b836";
const KEY = "admit-test-key";
const PHRASE = "BYPASS maple river otter";

let root = "";
let run = 0;
let clock = at(5, 30);
let verdict: unknown = { kind: "none", confidence: 0.9, reason: "no person" };
let classified = 0;
const saved: Record<string, string | undefined> = {};
const ENV = ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "PROXY_API_KEY", "PROXY_NATIVE_ENGINE", "HYGIENE_GATE_REMOTE", "HYGIENE_GATE_MACHINE", "DTHREAD_RELAY_THREAD", "HYGIENE_ASK_INTAKE", "PLATE_ACTIVITY_CONFIG"];

const statePath = () => process.env.HYGIENE_GATE_STATE!;
const disk = () => JSON.parse(readFileSync(statePath(), "utf8"));
const put = (state: unknown) => {
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
};
const baseState = (over: Record<string, unknown> = {}) => ({
  version: 1,
  startsAt: iso(at(5, 0)),
  images: [] as unknown[],
  filled: {},
  bypass: { count: 0, until: null, history: [] },
  delay: { count: 0, until: null, day: null, history: [] },
  debts: [] as unknown[],
  notes: [],
  extraGatedTriggers: [],
  ...over,
});
const bytesOf = (name: string) => Buffer.from(`\xff\xd8\xff${name}`, "latin1");
const shaOf = (name: string) => createHash("sha256").update(bytesOf(name)).digest("hex");
const body = (dispatch: string, text: string, over: Partial<AdmitBody> = {}): AdmitBody => ({
  thread: T,
  engineThread: ENGINE,
  dispatch,
  generation: 0,
  epoch: 1,
  origin: { client: "window", kind: "window" },
  human: { text, images: [] },
  reconcile: [],
  ...over,
});
const withImage = (dispatch: string, name: string, text = "", over: Partial<AdmitBody> = {}) => {
  const sha = shaOf(name);
  expect(admitImage(sha, bytesOf(name))).toEqual({ ok: true });
  return body(dispatch, text, { human: { text, images: [{ part: 0, sha256: sha }] }, ...over });
};
const admit = (b: AdmitBody) => admitRequest(structuredClone(b));
const bypassCount = () => disk().bypass.count as number;
const evalId = (dispatch: string, generation = 0) => `${T}/${dispatch}/${generation}`;
const envelope = (source: string, inner: string) =>
  `<codex_delegation>\n<source_thread_id>${source}</source_thread_id>\n<input>${inner.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</input>\n</codex_delegation>`;
const teeth = { kind: "teeth", confidence: 0.95, reason: "brushing" };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hygiene-admit-"));
  for (const key of ENV) saved[key] = process.env[key];
  process.env.PROXY_API_KEY = KEY;
  process.env.HYGIENE_GATE_MACHINE = "forge";
  process.env.DTHREAD_RELAY_THREAD = RELAY;
  delete process.env.HYGIENE_GATE_REMOTE;
  delete process.env.PROXY_NATIVE_ENGINE;
});
afterAll(() => {
  setGateDeps({});
  setGymFetcher();
  resetGateCache();
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  run++;
  const dir = join(root, `case-${run}`);
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  // Hermetic: a machine's own plate config (Arch may have one) must not reach these rows.
  process.env.PLATE_ACTIVITY_CONFIG = join(root, "no-plate-activity.json");
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  clock = at(5, 30);
  verdict = { kind: "none", confidence: 0.9, reason: "no person" };
  classified = 0;
  setGymFetcher(async () => ({ checkins: [], workouts: [] }));
  setGateDeps({
    now: () => clock,
    baseUrl: "http://127.0.0.1:3456",
    bypassWords: () => "maple river otter",
    wake: async () => "sent",
    classify: async () => {
      classified++;
      if (verdict instanceof Error) throw verdict;
      return verdict as never;
    },
    dhash: async () => null,
    captureTime: async (bytes) => bytes.equals(bytesOf("stale-screen")) ? clock - 60 * 60_000 : null,
    stripGps: async (image) => image,
    archive: () => "/dev/null",
  });
  put(baseState());
});

describe("A-1 typed: daemon text is never classified", () => {
  test("wrapper-shaped Alex text while armed is held (the break: classifyTurn would exempt it)", async () => {
    const answer = await admit(body("d1", "<heartbeat>\n<automation_id>x</automation_id>\n</heartbeat>"));
    expect(answer).toMatchObject({ outcome: "decision", action: "respond", held: true });
    expect(disk().commands[evalId("d1")]).toMatchObject({ action: "respond", held: true });
  });
  test("positive control: genuine text while clear is forwarded and journalled", async () => {
    clock = at(4, 30);
    const answer = await admit(body("d1", "hi"));
    expect(answer).toMatchObject({ outcome: "decision", action: "forward", held: false, gate: { armed: false } });
    expect(disk().commands[evalId("d1")]).toMatchObject({ action: "forward", thread: T, dispatch: "d1", generation: 0, machine: "forge", kind: "window" });
  });
  test("a held message is a daemon hold (§9.1), never the legacy held store", async () => {
    await admit(body("d1", "hi"));
    const held = JSON.parse(readFileSync(daemonHeldPath(statePath()), "utf8"));
    expect(held.held).toEqual([{ thread: T, machine: "forge", key: "cm:d1", since: iso(clock), generation: 0, seq: 1 }]);
    expect(existsSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"))).toBe(false);
    // `since` is never reset by a re-admission.
    clock += 60_000;
    await admit(body("d1", "hi", { generation: 1 }));
    expect(JSON.parse(readFileSync(daemonHeldPath(statePath()), "utf8")).held).toEqual([{ thread: T, machine: "forge", key: "cm:d1", since: iso(clock - 60_000), generation: 1, seq: 2 }]);
  });
  // M3 r2 (Copernicus M4 / Lorentz M1): a hold ends when its message is admitted, or at 24 h.
  const heldKeys = () => (existsSync(daemonHeldPath(statePath())) ? JSON.parse(readFileSync(daemonHeldPath(statePath()), "utf8")).held.map((h: { key: string }) => h.key) : []);
  test("hold, then the message forwards: its daemon hold is gone", async () => {
    expect(await admit(body("d1", "hi"))).toMatchObject({ held: true });
    expect(heldKeys()).toEqual(["cm:d1"]);
    await admit(body("d2", PHRASE));
    expect(await admit(body("d1", "hi", { generation: 1, previous: evalId("d1") }))).toMatchObject({ action: "forward" });
    expect(heldKeys()).toEqual([]);
  });
  test("a hold 24 h old is aged out at the next write; one just under stays", async () => {
    const DAY_MS = 24 * 3_600_000;
    const hold = (key: string, since: number) => ({ thread: T, machine: "forge", key, since: iso(since) });
    writeFileSync(daemonHeldPath(statePath()), JSON.stringify({ held: [hold("cm:d1", clock - DAY_MS), hold("cm:d2", clock - DAY_MS + 1)] }));
    expect(await admit(body("d3", "hi"))).toMatchObject({ held: true });
    expect(heldKeys()).toEqual(["cm:d2", "cm:d3"]);
  });
  // M4 (R2-M1): a late answer for an older generation never ends a newer generation's hold.
  test("old forward after a new hold: the late generation-0 answer keeps generation 1's hint", async () => {
    await admit(body("d2", PHRASE));
    expect(await admit(body("d1", "hi"))).toMatchObject({ action: "forward", held: false });
    // The gate locks again before generation 0 was delivered; its forward row stays.
    put(baseState({ commands: disk().commands }));
    clock += 60_000;
    expect(await admit(body("d1", "hi", { generation: 1, previous: evalId("d1") }))).toMatchObject({ held: true });
    expect(heldKeys()).toEqual(["cm:d1"]);
    // The stale generation-0 retry answers from its committed forward row.
    expect(await admit(body("d1", "hi"))).toMatchObject({ action: "forward", held: false });
    expect(heldKeys()).toEqual(["cm:d1"]);
  });
  test("old superseded after a new hold: voiding generation 0 keeps generation 1's hint", async () => {
    expect(await admit(body("d1", "hi"))).toMatchObject({ held: true });
    clock += 60_000;
    expect(await admit(body("d1", "hi", { generation: 1, previous: evalId("d1"), reconcile: [evalId("d1")] }))).toMatchObject({ held: true });
    expect(heldKeys()).toEqual(["cm:d1"]);
    expect(await admit(body("d1", "hi"))).toEqual({ outcome: "superseded" });
    expect(heldKeys()).toEqual(["cm:d1"]);
  });
  test("control: another dispatch's forward leaves this dispatch's hold alone", async () => {
    expect(await admit(body("d1", "hi"))).toMatchObject({ held: true });
    await admit(body("d2", PHRASE));
    expect(await admit(body("d3", "hi"))).toMatchObject({ action: "forward" });
    expect(heldKeys()).toEqual(["cm:d1"]);
  });
  test("a hold written while the decision ran (another copy's A6) outlives that decision's forward", async () => {
    await admit(body("d2", PHRASE));
    let raced = false;
    setRunTestHooks({
      beforeSave: () => {
        if (raced) return;
        raced = true;
        holdDaemon(statePath(), { thread: T, machine: "forge", key: "cm:d1", since: iso(clock), generation: 0 }, clock);
      },
    });
    try {
      expect(await admit(body("d1", "hi"))).toMatchObject({ action: "forward", held: false });
    } finally {
      setRunTestHooks({});
    }
    expect(raced).toBe(true);
    expect(heldKeys()).toEqual(["cm:d1"]);
  });
});

describe("A-3 dthread (proxy)", () => {
  test("a verified dthread BYPASS is answered", async () => {
    const answer = await admit(body("d1", envelope(RELAY, `<dthread_message>${PHRASE}</dthread_message>`), { origin: { client: "dthread", kind: "dthread" } }));
    expect(answer).toMatchObject({ outcome: "decision", action: "respond", held: false });
    expect(bypassCount()).toBe(1);
  });
  test("the same envelope from another chat is a relay: not_human, no effect", async () => {
    const answer = await admit(body("d1", envelope(T, `<dthread_message>${PHRASE}</dthread_message>`), { origin: { client: "dthread", kind: "dthread" } }));
    expect(answer).toEqual({ outcome: "not_human" });
    expect(bypassCount()).toBe(0);
    expect(disk().commands).toBeUndefined();
  });
  test("an envelope with more than the dthread message is a relay", async () => {
    const answer = await admit(body("d1", envelope(RELAY, `<urgent>now</urgent><dthread_message>${PHRASE}</dthread_message>`), { origin: { client: "dthread", kind: "dthread" } }));
    expect(answer).toEqual({ outcome: "not_human" });
    expect(bypassCount()).toBe(0);
  });
});

describe("A-6 released (proxy, D10)", () => {
  const released = (enrolled: boolean, verifiedPhone = false) => ({ origin: { client: "unenrolled:x", kind: "released", releasedBy: { enrolled, verifiedPhone } } });
  test("released unenrolled text while armed is held", async () => {
    expect(await admit(body("d1", "hello", released(false)))).toMatchObject({ outcome: "decision", action: "respond", held: true });
  });
  test("a BYPASS from a non-enrolled release is refused with no effect", async () => {
    const answer = await admit(body("d1", PHRASE, released(false)));
    expect(answer).toMatchObject({ outcome: "decision", action: "respond", held: false, text: "Send that from your window or phone." });
    expect(bypassCount()).toBe(0);
  });
  test("positive control: an enrolled release's BYPASS (or a verified phone's) is answered", async () => {
    await admit(body("d1", PHRASE, released(true)));
    expect(bypassCount()).toBe(1);
    put(baseState());
    await admit(body("d2", PHRASE, released(false, true)));
    expect(bypassCount()).toBe(1);
  });
});

describe("A-9 reconcile (§6.3)", () => {
  test("BYPASS committed, reply lost, Send again → the stored answer, one effect, the original voided", async () => {
    const first = await admit(body("d1", PHRASE));
    expect(bypassCount()).toBe(1);
    clock += 60_000;
    const again = await admit(body("d2", PHRASE, { reconcile: [evalId("d1")] }));
    expect(again).toMatchObject({ outcome: "decision", action: "respond", reconciled: true, text: (first as { text: string }).text });
    expect(bypassCount()).toBe(1);
    expect(disk().commands[evalId("d1")].void).toBe(true);
  });
  test("a void is written before the first arrival; the delayed original is superseded with no effect", async () => {
    await admit(body("d2", PHRASE, { reconcile: [evalId("d1")] }));
    expect(bypassCount()).toBe(1);
    expect(disk().commands[evalId("d1")].void).toBe(true);
    put({ ...disk(), bypass: { count: 1, until: null, history: disk().bypass.history } });
    expect(await admit(body("d1", PHRASE))).toEqual({ outcome: "superseded" });
    expect(bypassCount()).toBe(1);
  });
  test("positive control: a different command is decided fresh", async () => {
    await admit(body("d1", PHRASE));
    const again = await admit(body("d2", "DELAY", { reconcile: [evalId("d1")] }));
    expect(again).toMatchObject({ outcome: "decision", action: "respond" });
    expect((again as { reconciled?: boolean }).reconciled).toBeUndefined();
    expect(disk().delay.count).toBe(1);
  });
});

describe("A-11 journal (§16)", () => {
  test("a retry of a committed evalId answers from the row: one effect", async () => {
    // `gate.authorityNowMs` is the authority's clock at each answer; the rest is the row's.
    const first = { ...(await admit(body("d1", PHRASE))), gate: undefined };
    clock += 1_000;
    expect({ ...(await admit(body("d1", PHRASE))), gate: undefined }).toEqual(first);
    expect(bypassCount()).toBe(1);
  });
  test("a forward row answers its retry unchanged, and the row is pruned after 7 days", async () => {
    clock = at(4, 30);
    const first = await admit(body("d1", "hi"));
    expect(await admit(body("d1", "hi"))).toEqual(first);
    clock = at(4, 30, "2026-10-15") + 1_000;
    put({ ...disk(), startsAt: iso(clock + 86_400_000) });
    await admit(body("d9", "later"));
    expect(Object.keys(disk().commands)).toEqual([evalId("d9")]);
  });
  test("positive control: a new BYPASS after a re-lock is evaluated", async () => {
    await admit(body("d1", PHRASE));
    put({ ...disk(), bypass: { ...disk().bypass, until: null } });
    await admit(body("d2", PHRASE));
    expect(bypassCount()).toBe(2);
  });
  test("A8: a state that can't be read is state_outage, with nothing written", async () => {
    writeFileSync(statePath(), "{not json");
    resetGateCache();
    expect(await admit(body("d1", "hi"))).toEqual({ outcome: "state_outage" });
  });
  // §6.2: a throw inside the decision's save is ambiguous (500), never state_outage, because the
  // rename may have happened. The retry of the same evalId then decides once (§16).
  const throwOnce = (hook: "beforeSave" | "afterRename") => {
    let armed = true;
    setRunTestHooks({
      [hook]: () => {
        if (!armed) return;
        armed = false;
        throw new Error(`injected ${hook}`);
      },
    });
  };
  test("a throw inside the save before the rename is a 500 on the route; the retry has one effect", async () => {
    throwOnce("beforeSave");
    try {
      const answer = await handleRequest(
        new Request("http://localhost:3456/native/v1/admit", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` }, body: JSON.stringify(body("d1", PHRASE)) }),
        "127.0.0.1",
      );
      expect({ status: answer.status, body: await answer.json() }).toEqual({ status: 500, body: { error: "Admission outcome unknown" } });
      expect(bypassCount()).toBe(0);
      expect(await admit(body("d1", PHRASE))).toMatchObject({ outcome: "decision", action: "respond" });
      expect(bypassCount()).toBe(1);
    } finally {
      setRunTestHooks({});
    }
  });
  test("A-11 crash: a throw after the rename is ambiguous; the retry (after a restart) answers from the row, one effect", async () => {
    throwOnce("afterRename");
    try {
      await expect(admit(body("d1", PHRASE))).rejects.toBeInstanceOf(AdmitAmbiguous);
    } finally {
      setRunTestHooks({});
    }
    expect(bypassCount()).toBe(1);
    const row = disk().commands[evalId("d1")];
    expect(row).toMatchObject({ action: "respond" });
    resetGateCache();
    clock += 1_000;
    const retry = await admit(body("d1", PHRASE));
    expect(retry).toMatchObject({ outcome: "decision", action: "respond", text: row.answer });
    expect(bypassCount()).toBe(1);
  });
});

describe("K rows: the A1-A5 order", () => {
  const askIndex = (entries: Array<{ deliveryId: string; engineId: string; askId: string }>) =>
    entries.forEach((e) => registerAskDenial(statePath(), { ...e, slot: "teeth", generation: 1 }));
  test("K-1: the kill switch forwards every part, armed:false, disabled, no journal row", async () => {
    writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
    const answer = await admit(withImage("d1", "p1", "hi"));
    expect(answer).toMatchObject({ outcome: "decision", action: "forward", held: false, gate: { armed: false, clearUntilMs: null, disabled: true }, parts: [{ part: 0, sha256: shaOf("p1"), kind: "original" }] });
    expect(disk().commands).toBeUndefined();
    expect(classified).toBe(0);
  });
  test("K-1 positive control: the switch removed → gated (held)", async () => {
    expect(await admit(body("d1", "hi"))).toMatchObject({ action: "respond", held: true });
  });
  test("K-2: a passed gym deadline with a stale sync refreshes before deciding", async () => {
    let fetched = 0;
    setGymFetcher(async () => (fetched++, { checkins: [], workouts: [] }));
    // A 01:00 session is past its deadline at 05:30; the last read (00:30) is stale.
    put(baseState({ gym: { plans: [{ id: "g1", start: iso(at(1, 0)), graceMin: 30, status: "planned", createdAt: iso(at(0, 10)), log: [] }], sessions: [], checkins: [], syncedAt: iso(at(0, 30)) } }));
    await admit(body("d1", "hi"));
    expect(fetched).toBe(1);
  });
  test("K-3: a matched ask delivery is a restricted respond, journalled", async () => {
    askIndex([{ deliveryId: "dl-1", engineId: ENGINE, askId: "a1" }]);
    const answer = await admit(body("d1", "[hygiene-ask-delivery:dl-1] status"));
    expect(answer).toMatchObject({ outcome: "decision", action: "respond", restricted: true });
    expect(disk().commands[evalId("d1")]).toMatchObject({ action: "respond", restricted: true });
  });
  test("K-4: kill switch + a matched denial entry → the restricted refusal, on gateRequest and on admit", async () => {
    writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
    askIndex([{ deliveryId: "dl-1", engineId: ENGINE, askId: "a1" }]);
    const request = { model: "opus", prompt_cache_key: ENGINE, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] } as ResponsesRequest;
    expect(await gateRequest(request)).toMatchObject({ action: "respond", restrictedAsk: true });
    expect(await admit(body("d1", "hi"))).toMatchObject({ outcome: "decision", action: "respond", restricted: true });
  });
  test("K-5: kill switch + an unreadable denial index → the index refusal on both", async () => {
    writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
    writeFileSync(join(process.env.PROXY_STATE_DIR!, "hygiene-ask-index.json"), "{bad");
    const request = { model: "opus", prompt_cache_key: ENGINE, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] } as ResponsesRequest;
    expect(await gateRequest(request)).toMatchObject({ action: "respond", text: "Item ask denial index unavailable; request refused." });
    expect(await admit(body("d1", "hi"))).toMatchObject({ action: "respond", restricted: true, text: "Item ask denial index unavailable; request refused." });
  });
  test("K-4/K-5 positive control: disabled, unindexed input → forward on both", async () => {
    writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
    const request = { model: "opus", prompt_cache_key: ENGINE, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] } as ResponsesRequest;
    expect(await gateRequest(request)).toMatchObject({ action: "forward" });
    expect(await admit(body("d1", "hi"))).toMatchObject({ action: "forward" });
  });
});

describe("A6 checking reply", () => {
  test("armed with a photo checking: CHECKING_TEXT, a daemon hold, no journal row", async () => {
    let answer: unknown;
    await whileChecking(statePath(), async () => {
      answer = await admit(body("d1", "hi"));
    });
    expect(answer).toMatchObject({ outcome: "decision", action: "respond", held: true, text: CHECKING_TEXT });
    expect(JSON.parse(readFileSync(daemonHeldPath(statePath()), "utf8")).held).toEqual([{ thread: T, machine: "forge", key: "cm:d1", since: iso(clock), generation: 0, seq: 1 }]);
    expect(disk().commands).toBeUndefined();
  });
  test("a text-only message is told another photo is being checked, never 'photo received'", async () => {
    let answer: { text?: string } = {};
    await whileChecking(statePath(), async () => {
      answer = (await admit(body("d1", "https://www.instagram.com/reel/x ???"))) as { text?: string };
    });
    expect(answer.text).toBe("📸 another photo is being checked. This message is held; the chat wakes on its own once the gate unlocks.");
    expect(answer.text).not.toContain("photo received");
  });
  test("guard: a message with its own photo goes to the locked decision, never the checking text", async () => {
    verdict = teeth;
    // A real competing check: another copy holds the gate's lock and the check mark.
    const lock = `${statePath()}.lock`;
    const mark = join(process.env.PROXY_STATE_DIR!, "hygiene-checking.json");
    const other = Bun.spawn(["flock", "-x", "-o", lock, "sleep", "10"], { stdout: "ignore", stderr: "ignore" });
    let pending: Promise<unknown> | undefined;
    try {
      for (let i = 0; i < 200 && !existsSync(lock); i++) await Bun.sleep(5);
      await Bun.sleep(100);
      writeFileSync(mark, JSON.stringify({ pid: other.pid, until: Date.now() + 60_000 }));
      pending = admit(withImage("d1", "p1", "here it is"));
      let settled = false;
      void pending.finally(() => (settled = true));
      await Bun.sleep(300);
      // It waits for the lock: not answered, not classified, while the other check runs.
      expect(settled).toBe(false);
      expect(classified).toBe(0);
    } finally {
      other.kill();
      await other.exited;
      rmSync(mark, { force: true });
    }
    const answer = (await pending) as { text?: string; held?: boolean };
    expect(classified).toBe(1);
    expect(answer.text ?? "").not.toContain("photo received, checking");
    expect(answer.text ?? "").not.toContain("being checked");
    expect(answer).toMatchObject({ outcome: "decision", parts: [{ part: 0, credit: { result: "accepted" } }] });
  });
});

describe("opportunistic photo checks", () => {
  beforeEach(() => {
    clock = at(17, 31);
    const morning = iso(at(6, 0));
    put(
      baseState({
        weighInStartsAt: iso(at(5, 0)),
        filled: { [`${DAY}/morning-teeth`]: morning, [`${DAY}/morning-weight`]: morning },
      }),
    );
    verdict = { kind: "weight", confidence: 0.95, reason: "Raw steak on a kitchen scale", reading: "259 g" };
  });

  test("gateRequest and history keep the ribeye when weight isn't due", async () => {
    const content = [
      { type: "input_text", text: "Rib eye" },
      { type: "input_image", image_url: `data:image/jpeg;base64,${bytesOf("steak").toString("base64")}` },
    ];
    const request = { model: "opus", prompt_cache_key: T, input: [{ role: "user", content }] } as ResponsesRequest;
    const decision = await gateRequest(structuredClone(request));
    expect(disk().images).toMatchObject([{ kind: "weight", verdict: "rejected", locked: false }]);
    expect(decision).toMatchObject({ action: "forward", request: { input: request.input } });
    const native = await gateRequest(structuredClone(request), { deferOutageDelivery: true });
    expect(native).toMatchObject({ action: "forward", request: { input: request.input } });
    expect(reapply(request, disk()).input).toEqual(request.input);
  });

  test("a phone chat screenshot passes silently, with the verdict saved", async () => {
    verdict = { kind: "none", confidence: 0.99, reason: "messaging screenshot" };
    const answer = await admit(withImage("d1", "screen", "", { origin: { client: "phone", kind: "window" } }));
    expect(answer).toMatchObject({ action: "forward", parts: [{ kind: "original", credit: { result: "rejected" } }] });
    expect(answer).not.toHaveProperty("parts.0.credit.line");
    expect(disk().images).toMatchObject([{ locked: false, kind: "none", source: { thread: T }, verdict: "rejected" }]);
  });

  test("a locked screenshot still explains the rejection", async () => {
    put(baseState());
    verdict = { kind: "none", confidence: 0.99, reason: "messaging screenshot" };
    expect(await admit(withImage("d1", "screen"))).toMatchObject({
      action: "respond", text: expect.stringContaining("photo not accepted: messaging screenshot"),
      parts: [{ credit: { line: expect.stringContaining("photo not accepted") } }],
    });
  });

  test("an explicit Cairn proof still explains the rejection while unlocked", async () => {
    verdict = { kind: "none", confidence: 0.99, reason: "messaging screenshot" };
    const result = await submitProof({ mediaType: "image/jpeg", bytes: bytesOf("screen") }, { kind: "shower", slot: () => true });
    expect(result.message).toContain("photo not accepted: messaging screenshot");
    expect(disk().images).toMatchObject([{ locked: false, source: { thread: "cairn" } }]);
  });

  test("an unlocked classifier outage keeps the photo unchecked and retryable", async () => {
    verdict = new Error("classifier down");
    const first = await admit(withImage("d1", "early"));
    expect(first).toMatchObject({ action: "forward", parts: [{ kind: "unchecked", credit: { result: "retry" } }] });
    expect(disk().images).toEqual([]);
    verdict = teeth;
    expect(await admit(withImage("d1", "early", "", { generation: 1 }))).toMatchObject({
      parts: [{ kind: "withheld", credit: { result: "accepted", line: expect.stringContaining("✅") } }],
    });
  });

  test("a successful silent recheck clears the earlier classifier warning", async () => {
    verdict = new Error("classifier down");
    const first = await admit(withImage("d1", "screen"));
    expect(first).toHaveProperty("parts.0.credit.line", expect.stringContaining("classifier error"));
    verdict = { kind: "none", confidence: 0.99, reason: "screenshot" };
    const second = await admit(withImage("d1", "screen", "", { generation: 1 }));
    expect(second).toMatchObject({ parts: [{ kind: "original", credit: { result: "rejected" } }] });
    expect(second).not.toHaveProperty("parts.0.credit.line");
  });

  test("a stale photo stays silent and a duplicate stays private and silent", async () => {
    const stale = await admit(withImage("d1", "stale-screen"));
    expect(stale).toMatchObject({ parts: [{ kind: "original", credit: { result: "stale" } }] });
    expect(stale).not.toHaveProperty("parts.0.credit.line");
    verdict = teeth;
    await admit(withImage("d2", "early"));
    const copy = await admit(withImage("d3", "early"));
    expect(copy).toMatchObject({ parts: [{ kind: "withheld", credit: { result: "duplicate" } }] });
    expect(copy).not.toHaveProperty("parts.0.credit.line");
    expect(disk().images.map((r: { verdict: string }) => r.verdict)).toEqual(["stale", "accepted", "duplicate"]);
  });

  test("admit keeps the ribeye without a not-due card even on retry", async () => {
    const turn = withImage("d1", "steak", "Rib eye");
    for (const answer of [await admit(turn), await admit(turn)]) {
      expect(disk().images).toMatchObject([{ kind: "weight", verdict: "rejected", locked: false }]);
      expect(answer).toMatchObject({
        action: "forward",
        parts: [{ sha256: shaOf("steak"), kind: "original", credit: { result: "rejected" } }],
      });
      expect(answer).not.toHaveProperty("parts.0.credit.line");
      expect(JSON.stringify(answer)).not.toContain("image withheld");
    }
  });

  for (const kind of ["shower", "teeth"]) {
    test(`a rejected ${kind} photo stays private while unlocked`, async () => {
      verdict = { kind, confidence: 0.1, reason: "unclear" };
      const answer = await admit(withImage("d1", kind, "photo"));
      expect(answer).not.toHaveProperty("parts.0.credit.line");
      expect(answer).toMatchObject({
        parts: [{ kind: "withheld", credit: { result: "rejected" } }],
      });
      expect(disk().images[0]).toMatchObject({ kind, locked: false });
    });
  }

  test("an early shower credit is still withheld", async () => {
    verdict = { kind: "shower", confidence: 0.95, reason: "wet hair" };
    expect(await admit(withImage("d1", "shower"))).toMatchObject({
      parts: [{ kind: "withheld", credit: { result: "accepted", line: expect.stringContaining("✅") } }],
    });
    expect(disk().images[0].locked).toBe(false);
  });

  test("a rejected weight photo with a teeth lock is still withheld", async () => {
    put(baseState());
    expect(await admit(withImage("d1", "steak", "Rib eye"))).toMatchObject({
      parts: [{ kind: "withheld", credit: { result: "rejected" } }],
    });
    expect(disk().images[0].locked).toBe(true);
  });
});

describe("I rows: parts and credit (§7)", () => {
  test("I-4: a classifier error → unchecked, not credited; recovery at the next generation → credited once", async () => {
    verdict = new Error("classifier down");
    const first = await admit(withImage("d1", "p1"));
    expect(first).toMatchObject({ outcome: "decision", parts: [{ part: 0, kind: "unchecked" }] });
    verdict = teeth;
    const second = await admit(withImage("d1", "p1", "", { generation: 1 }));
    expect(second).toMatchObject({ outcome: "decision", parts: [{ part: 0, kind: "withheld", credit: { result: "accepted" } }] });
    expect((second as { parts: Array<{ credit: { line?: string } }> }).parts[0].credit.line).toContain("✅");
    expect(disk().images.filter((r: { verdict: string }) => r.verdict === "accepted")).toHaveLength(1);
  });
  test("I-4 positive control: a normal photo while clear → original", async () => {
    clock = at(4, 30);
    expect(await admit(withImage("d1", "cat"))).toMatchObject({ action: "forward", parts: [{ part: 0, kind: "original" }] });
  });
  test("I-5: credit, lose the reply, retry → the same line, one credit", async () => {
    verdict = teeth;
    const first = (await admit(withImage("d1", "p1"))) as { parts: Array<{ credit: { line?: string } }> };
    const line = first.parts[0].credit.line;
    expect(line).toContain("✅");
    const retry = (await admit(withImage("d1", "p1"))) as { parts: Array<{ credit: { line?: string } }> };
    expect(retry.parts[0].credit.line).toBe(line);
    expect(disk().images).toHaveLength(1);
    expect(classified).toBe(1);
  });
  test("I-6: a proof credited while another debt locks → credited, held; its re-decision keeps the first line", async () => {
    verdict = teeth;
    put(baseState({ debts: [{ id: "p", at: iso(clock - 60_000), skipped: [], items: [], status: "penance", ruledAt: iso(clock - 60_000), penance: { description: "x", setAt: iso(clock - 60_000) } }] }));
    const first = (await admit(withImage("d1", "p1"))) as { action: string; held: boolean; parts: Array<{ kind: string; credit: { line?: string } }> };
    expect(first).toMatchObject({ action: "respond", held: true, parts: [{ kind: "withheld", credit: { result: "accepted" } }] });
    const again = (await admit(withImage("d1", "p1", "", { generation: 1 }))) as typeof first;
    expect(again.parts[0].credit.line).toBe(first.parts[0].credit.line);
  });
  test("I-6 positive control: a proof with nothing else due → forward", async () => {
    verdict = teeth;
    expect(await admit(withImage("d1", "p1"))).toMatchObject({ action: "forward" });
  });
});

describe("routes (§1.1, §3.1)", () => {
  const call = (path: string, init: RequestInit & { auth?: boolean } = {}) =>
    handleRequest(
      new Request(`http://localhost:3456${path}`, { method: "POST", ...init, headers: { "content-type": "application/json", ...(init.auth === false ? {} : { authorization: `Bearer ${KEY}` }), ...(init.headers as Record<string, string>) } }),
      "127.0.0.1",
    );
  test("admit, image, permit and probe answer without PROXY_NATIVE_ENGINE", async () => {
    expect(process.env.PROXY_NATIVE_ENGINE).toBeUndefined();
    const sha = shaOf("r1");
    expect((await call(`/native/v1/admit/image/${sha}`, { method: "PUT", body: bytesOf("r1"), headers: { "content-type": "application/octet-stream" } })).status).toBe(200);
    const admitted = await call("/native/v1/admit", { body: JSON.stringify(body("d1", "hi", { human: { text: "hi", images: [{ part: 0, sha256: sha }] } })) });
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toMatchObject({ outcome: "decision" });
    expect((await call("/native/v1/admit/probe", { body: "{}" })).status).toBe(200);
    // The other native routes still need the engine.
    expect((await call("/native/v1/scrub", { body: "{}" })).status).toBe(404);
  });
  test("the bearer and loopback checks apply", async () => {
    expect((await call("/native/v1/admit", { body: "{}", auth: false })).status).toBe(401);
    const remote = await handleRequest(new Request("http://localhost:3456/native/v1/admit", { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: "{}" }), "100.64.0.9");
    expect(remote.status).toBe(403);
  });
  test("an image whose bytes don't match its name is refused, and a missing image is admission_refused", async () => {
    expect((await call(`/native/v1/admit/image/${shaOf("x")}`, { method: "PUT", body: bytesOf("y"), headers: { "content-type": "application/octet-stream" } })).status).toBe(422);
    const answer = await call("/native/v1/admit", { body: JSON.stringify(body("d1", "", { human: { text: "", images: [{ part: 0, sha256: shaOf("never-put") }] } })) });
    expect(answer.status).toBe(422);
    expect(await answer.json()).toMatchObject({ outcome: "admission_refused", reason: "image_missing" });
  });
  test("a malformed body is admission_refused (400)", async () => {
    const answer = await call("/native/v1/admit", { body: JSON.stringify({ thread: T }) });
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ outcome: "admission_refused" });
  });
});

describe("N rows: note owners, release, delivered and the render cap (§10)", () => {
  const HOUR = 3_600_000;
  const DEBT = "2026-10-07-1";
  const call = (path: string, payload: unknown, auth = true) =>
    handleRequest(
      new Request(`http://localhost:3456${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${KEY}` } : {}) },
        body: JSON.stringify(payload),
      }),
      "127.0.0.1",
    );
  const release = (id: string) => call("/native/v1/admit/notes/release", { thread: T, evalId: id });
  const delivered = (id: string) => call("/native/v1/admit/delivered", { thread: T, evalId: id });
  type Notes = { action: string; notes: Array<{ debtId: string }> };
  const notesOf = async (b: AdmitBody) => {
    const answer = (await admit(b)) as Notes;
    expect(answer.action).toBe("forward");
    return answer.notes.map((n) => n.debtId);
  };
  const note = () => (disk().notes as Array<Record<string, unknown>>).find((n) => n.debtId === DEBT)!;
  /** Moves the note's write back in time: its owner never confirmed (Uncertain). */
  const age = (ms: number) => {
    const state = disk();
    for (const n of state.notes) if (n.debtId === DEBT) n.ownedAt = iso(clock - ms);
    put(state);
  };
  beforeEach(() => {
    clock = at(4, 30);
    put(baseState({ debts: [{ id: DEBT, at: iso(clock - HOUR), skipped: ["shower"], items: ["shower"], itemsComplete: false, status: "open" }] }));
  });

  test("N-1: two admissions before either echo → the note once, reserved by the first evalId", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    expect(await notesOf(body("d2", "two"))).toEqual([]);
    expect(note()).toMatchObject({ owner: evalId("d1"), renders: 1, key: "cm:d1" });
    expect(note().delivered).toBeUndefined();
  });
  test("N-1 positive control: a single message gets the note once, and its retry the same note", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    expect(disk().notes).toHaveLength(1);
  });
  test("N-2: a gen-0 release delayed until gen 1 owns the note → gen 1 keeps it", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    expect(await notesOf(body("d1", "one", { generation: 1, previous: evalId("d1") }))).toEqual([DEBT]);
    // A plain ownership move is not a render.
    expect(note()).toMatchObject({ owner: evalId("d1", 1), renders: 1 });
    const late = await release(evalId("d1"));
    expect(late.status).toBe(200);
    expect(await late.json()).toEqual({ ok: true, notes: 0 });
    expect(note()).toMatchObject({ owner: evalId("d1", 1) });
    // A late delivered for the old generation finds no owner either.
    expect(await (await delivered(evalId("d1"))).json()).toEqual({ ok: true, notes: 0 });
    expect(note().delivered).toBeUndefined();
  });
  test("N-2 positive control: the current generation's release deletes the note; the next message reserves it anew", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    expect(await (await release(evalId("d1"))).json()).toEqual({ ok: true, notes: 1 });
    expect(disk().notes).toHaveLength(0);
    expect(await notesOf(body("d2", "two"))).toEqual([DEBT]);
    expect(note()).toMatchObject({ owner: evalId("d2"), renders: 1 });
  });
  test("delivered marks the owner's notes; a later message gets nothing", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    expect(await (await delivered(evalId("d1"))).json()).toEqual({ ok: true, notes: 1 });
    expect(note()).toMatchObject({ delivered: true });
    // A delivered note is never released.
    expect(await (await release(evalId("d1"))).json()).toEqual({ ok: true, notes: 0 });
    age(48 * HOUR);
    expect(await notesOf(body("d2", "two"))).toEqual([]);
  });
  test("N-4: an Uncertain owner over 24 h → released at the next admission, rendered once more", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    age(25 * HOUR);
    expect(await notesOf(body("d2", "two"))).toEqual([DEBT]);
    expect(note()).toMatchObject({ owner: evalId("d2"), renders: 2, key: "cm:d2" });
    // The new owner holds it for its own 24 h.
    expect(await notesOf(body("d3", "three"))).toEqual([]);
  });
  test("N-4 positive control: under 24 h the reservation holds", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    age(23 * HOUR);
    expect(await notesOf(body("d2", "two"))).toEqual([]);
    expect(note()).toMatchObject({ owner: evalId("d1"), renders: 1 });
  });
  test("Send again releases the Uncertain owner at once (§10): one more render", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    expect(await notesOf(body("d2", "one", { reconcile: [evalId("d1")] }))).toEqual([DEBT]);
    expect(note()).toMatchObject({ owner: evalId("d2"), renders: 2 });
  });
  test("a held (respond) admission takes no note and spends no render", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    age(25 * HOUR);
    clock = at(5, 30);
    expect(await admit(body("d2", "two"))).toMatchObject({ action: "respond", notes: [] });
    expect(note()).toMatchObject({ owner: evalId("d1"), renders: 1 });
  });
  test("N-5: three successive Uncertain owners → 3 renders, then delivered, no fourth", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    age(25 * HOUR);
    expect(await notesOf(body("d2", "two"))).toEqual([DEBT]);
    age(25 * HOUR);
    expect(await notesOf(body("d3", "three"))).toEqual([DEBT]);
    expect(note()).toMatchObject({ owner: evalId("d3"), renders: 3 });
    age(25 * HOUR);
    expect(await notesOf(body("d4", "four"))).toEqual([]);
    expect(note()).toMatchObject({ owner: evalId("d3"), renders: 3, delivered: true });
    expect(disk().notes).toHaveLength(1);
  });
  test("N-5 positive control: a delivered after the first render ends repeats", async () => {
    expect(await notesOf(body("d1", "one"))).toEqual([DEBT]);
    await delivered(evalId("d1"));
    age(25 * HOUR);
    expect(await notesOf(body("d2", "two"))).toEqual([]);
    expect(note()).toMatchObject({ owner: evalId("d1"), renders: 1, delivered: true });
  });
  test("legacy notes (no owner) are Codex's: not given to an admission, not released, not capped", async () => {
    const legacy = { thread: T, key: "abc123:4", debtId: DEBT, text: "legacy" };
    put({ ...disk(), notes: [legacy] });
    expect(await notesOf(body("d1", "one"))).toEqual([]);
    expect(await (await release(evalId("d1"))).json()).toEqual({ ok: true, notes: 0 });
    expect(await (await delivered(evalId("d1"))).json()).toEqual({ ok: true, notes: 0 });
    expect(disk().notes).toEqual([legacy]);
  });
  test("the notes routes check the bearer and the body", async () => {
    expect((await call("/native/v1/admit/notes/release", { thread: T, evalId: evalId("d1") }, false)).status).toBe(401);
    expect((await call("/native/v1/admit/notes/release", { thread: T })).status).toBe(400);
    expect((await call("/native/v1/admit/delivered", { evalId: evalId("d1") })).status).toBe(400);
  });
});

describe("plate on the admit answer (§11): local, forward only", () => {
  const usePlate = () => {
    const file = join(process.env.PROXY_STATE_DIR!, "plate-activity.json");
    // plate itself unreachable: the block pins null and the admission still succeeds.
    writeFileSync(file, JSON.stringify({ threads: [T], plateUrl: "http://127.0.0.1:9" }));
    process.env.PLATE_ACTIVITY_CONFIG = file;
  };
  test("a forward in a plate thread carries `plate`; a respond carries none", async () => {
    usePlate();
    clock = at(4, 30);
    expect(await admit(body("d1", "hi"))).toMatchObject({ action: "forward", plate: null });
    clock = at(5, 30);
    const held = (await admit(body("d2", "two"))) as Record<string, unknown>;
    expect(held.action).toBe("respond");
    expect("plate" in held).toBe(false);
  });
  test("positive control: a thread out of plate's scope gets no `plate` field", async () => {
    clock = at(4, 30);
    const answer = (await admit(body("d1", "hi"))) as Record<string, unknown>;
    expect(answer.action).toBe("forward");
    expect("plate" in answer).toBe(false);
  });
  test("a hopped admission renders no plate on the authority: the follower renders its own (§15.2)", async () => {
    usePlate();
    clock = at(4, 30);
    const answer = (await admitRequest(structuredClone(body("d1", "hi")), { hopped: true, machine: "arch" })) as Record<string, unknown>;
    expect(answer.action).toBe("forward");
    expect("plate" in answer).toBe(false);
  });
});

describe("H-1 the daemon held file (§9.1, F7)", () => {
  const CODEX = "0c0ffee0-0000-7000-8000-0000000000c0";
  const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
  const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const codexTurn = (text: string) =>
    ({ model: "opus", prompt_cache_key: CODEX, client_metadata: meta, input: [user("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"), user(text)] }) as unknown as ResponsesRequest;
  const legacyHeld = () => {
    const path = join(process.env.PROXY_STATE_DIR!, "hygiene-held.json");
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")).held as Array<{ thread: string }>) : [];
  };
  let hints: Array<{ thread: string; machine: string }> = [];
  beforeEach(() => {
    hints = [];
    setGateDeps({
      now: () => clock,
      bypassWords: () => "maple river otter",
      wake: async () => "sent",
      hint: async (h) => void hints.push(h),
      classify: async () => verdict as never,
      dhash: async () => null,
      captureTime: async () => null,
    });
  });

  test("an agy hold outlives a Codex hold, its release and a wake flush, and its hint fires", async () => {
    expect(await admit(body("d1", "hi"))).toMatchObject({ action: "respond", held: true });
    expect(await gateRequest(codexTurn("hello"))).toMatchObject({ action: "respond" });
    expect(legacyHeld().map((h) => h.thread)).toEqual([CODEX]);
    expect(hints).toEqual([]); // armed: nothing is hinted
    clock += 60_000;
    expect(await gateRequest(codexTurn(PHRASE))).toBeDefined();
    await flushWakes();
    // Positive control: the Codex hold is released as today.
    expect(legacyHeld()).toEqual([]);
    // The agy hold is in its own file, untouched, and the unlock hinted its chat once.
    expect(JSON.parse(readFileSync(daemonHeldPath(statePath()), "utf8")).held).toEqual([{ thread: T, machine: "forge", key: "cm:d1", since: iso(clock - 60_000), generation: 0, seq: 1 }]);
    expect(hints).toEqual([{ thread: T, machine: "forge" }]);
  });

  test("hints are coalesced per chat: a second open decision soon after hints nothing new", async () => {
    await admit(body("d1", "hi"));
    clock += 60_000;
    await gateRequest(codexTurn(PHRASE));
    await gateRequest(codexTurn("and again"));
    await flushWakes();
    expect(hints).toEqual([{ thread: T, machine: "forge" }]);
  });

  test("no daemon hold: an unlock hints nothing", async () => {
    await gateRequest(codexTurn("hello"));
    clock += 60_000;
    await gateRequest(codexTurn(PHRASE));
    await flushWakes();
    expect(hints).toEqual([]);
  });
});

// M3 r2 (Copernicus M5): the image store is bounded, refuses before writing, and expires without uploads.
describe("image store bound and expiry", () => {
  const upload = (name: string) =>
    handleRequest(
      new Request(`http://localhost:3456/native/v1/admit/image/${shaOf(name)}`, { method: "PUT", body: bytesOf(name), headers: { "content-type": "application/octet-stream", authorization: `Bearer ${KEY}` } }),
      "127.0.0.1",
    );
  const stored = (name: string) => existsSync(join(imageDir(), shaOf(name)));
  const age = (name: string, ms: number) => {
    const when = new Date(Date.now() - ms);
    utimesSync(join(imageDir(), shaOf(name)), when, when);
  };
  afterEach(() => setImageStoreLimitsForTests(null));
  test("the bound: a new image past the count or byte total is refused (503) before it is written; a resend still passes", async () => {
    setImageStoreLimitsForTests({ count: 2, bytes: 1 << 20 });
    expect((await upload("b1")).status).toBe(200);
    expect((await upload("b2")).status).toBe(200);
    const full = await upload("b3");
    expect({ status: full.status, body: await full.json() }).toEqual({ status: 503, body: { error: "Image store full" } });
    expect(stored("b3")).toBe(false);
    expect((await upload("b1")).status).toBe(200);
    setImageStoreLimitsForTests({ count: 100, bytes: bytesOf("c1").length * 2 });
    expect((await upload("c1")).status).toBe(503);
    expect(stored("c1")).toBe(false);
  });
  test("abandoned uploads expire at 7 days, and the bound then has room again", async () => {
    setImageStoreLimitsForTests({ count: 2, bytes: 1 << 20 });
    await upload("a1");
    await upload("a2");
    age("a1", 7 * 86_400_000);
    expect((await upload("a3")).status).toBe(200);
    expect([stored("a1"), stored("a2"), stored("a3")]).toEqual([false, true, true]);
  });
  test("expiry while idle: an admission with no upload prunes an expired image", async () => {
    await upload("i1");
    age("i1", 7 * 86_400_000);
    await admit(body("d1", "hi"));
    expect(stored("i1")).toBe(false);
  });
  test("positive control: an image under 7 days stays", async () => {
    await upload("k1");
    age("k1", 7 * 86_400_000 - 60_000);
    await admit(body("d1", "hi"));
    expect(stored("k1")).toBe(true);
  });
});
