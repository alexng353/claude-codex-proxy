/**
 * dhg3 M3: the admit route (design-r5 §3.2 A1-A8, §3.4, §6.3, §7, §9.1, §16).
 * Rows: A-1, A-3 (proxy), A-6 (proxy), A-9, A-11, K-1 … K-5, I-4, I-5, I-6, and the
 * route's placement before `handleNativeRoute` (§1.1).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime } from "../src/hygiene";
import { admitImage, admitRequest, daemonHeldPath, type AdmitBody } from "../src/hygiene-admit";
import { CHECKING_TEXT, gateRequest, resetGateCache, setGateDeps } from "../src/hygiene-gate";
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
const ENV = ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "PROXY_API_KEY", "PROXY_NATIVE_ENGINE", "HYGIENE_GATE_REMOTE", "HYGIENE_GATE_MACHINE", "DTHREAD_RELAY_THREAD", "HYGIENE_ASK_INTAKE"];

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
    captureTime: async () => null,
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
    expect(held.held).toEqual([{ thread: T, machine: "forge", key: "cm:d1", since: iso(clock) }]);
    expect(existsSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"))).toBe(false);
    // `since` is never reset by a re-admission.
    clock += 60_000;
    await admit(body("d1", "hi", { generation: 1 }));
    expect(JSON.parse(readFileSync(daemonHeldPath(statePath()), "utf8")).held).toEqual([{ thread: T, machine: "forge", key: "cm:d1", since: iso(clock - 60_000) }]);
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
    expect(JSON.parse(readFileSync(daemonHeldPath(statePath()), "utf8")).held).toEqual([{ thread: T, machine: "forge", key: "cm:d1", since: iso(clock) }]);
    expect(disk().commands).toBeUndefined();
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
