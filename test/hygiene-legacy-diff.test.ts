/**
 * dhg3 X-1 (design-r5 §17.2): the gate's decisions are byte-identical after the run core.
 *
 * The same recorded scenarios run through five routes: Codex `gateRequest`, the router's and
 * a follower's `/hygiene/gate` hop, the follower's `/hygiene/native-gate`, and native
 * prepare's `gateRequest(..., {deferOutageDelivery})`. Each step's answer, the saved state
 * (minus the new `covers` field), the held store, every wake sent, in send order, and the
 * number of Uplifting reads (whether a gym refresh ran) are compared with the outputs of the
 * code before the run core (0314ae4), recorded in fixtures/x1-legacy-0314ae4.json by running
 * this file there with X1_RECORD=<path>.
 *
 * Every scenario runs twice: once with no permit, and once with an open, non-conflicting
 * permit (a lookup naming no image) granted before each step. Both must match the same legacy
 * outputs, and the permit run must never form a hold marker. The G4 rows (kill switch with an
 * ask denial entry, an unreadable ask index, an ask marker on a follower whose authority is
 * down; a follower with the authority down; a turn during a photo check) are among them.
 * In the follower rows only Codex and native prepare act as the follower; the three hop routes
 * reach a proxy that itself follows, so they answer its loop guard (508, 403), compared too.
 * Plate rows are not compared here: PLATE_ACTIVITY_CONFIG points at no file, so no route
 * renders one (plate is covered by hygiene-plate*.test.ts).
 *
 * One known difference: the store's `wakes` array is compared in id order. A release now
 * applies at the run's end, so its unlock wakes are appended after a photo notice the same
 * run queued at its rename; before, they came first. Every entry, and the send order, is
 * unchanged (r4 reader Jason L2).
 *
 * A second, not from dhg3: the gym unlock instruction was reworded by hygiene-gym-photo-judge
 * (ff40355, hygiene.ts and gym.ts), which landed on main between 0314ae4 and dhg3 M2. No
 * commit has that wording without the run core, so the clause is masked on both sides
 * (`gymClause`); the rest of each gym row, and whether a refresh ran, is compared.
 *
 * A third, not from dhg3: the checking reply (CHECKING_TEXT) was reworded by
 * hygiene-checking-text-no-photo (2026-12-19), wording only. The exact old string on the
 * fixture side and the exact new constant on the live side become one placeholder
 * (`checkingText`); each side must hit at least once, and everything else is compared as is.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime } from "../src/hygiene";
import { registerAskDenial } from "../src/hygiene-ask-index";
import { CHECKING_TEXT, flushWakes, gateRequest, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import { whileChecking } from "../src/hygiene-wake";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const FIXTURE = join(import.meta.dir, "fixtures", "x1-legacy-0314ae4.json");
const DAY = "2026-10-08";
const at = (h: number, m: number) => zonedTime(DAY, h * 60 + m);
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const B = "01a15cc2-0000-7000-8000-000000000001";
const KEY = "x1-test-key";
/** Nothing listens here: the follower rows' authority is down (connection refused). */
const DEAD_AUTHORITY = "http://127.0.0.1:1";

let root = "";
let clock = at(5, 30);
let verdict = { kind: "none", confidence: 0.9, reason: "no person" };
let sent: Array<{ id: string; thread: string; machine?: string; text: string }> = [];
let gymReads = 0;
/** The permit file's API; absent at 0314ae4, so it is loaded only when not recording. */
let permits: typeof import("../src/hygiene-permits") | null = null;
const saved: Record<string, string | undefined> = {};
const ENV = ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "PROXY_API_KEY", "HYGIENE_GATE_KEY", "PROXY_NATIVE_ENGINE", "HYGIENE_GATE_REMOTE", "HYGIENE_GATE_MACHINES", "HYGIENE_GATE_MACHINE", "PLATE_ACTIVITY_CONFIG"];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hygiene-x1-"));
  for (const key of ENV) saved[key] = process.env[key];
  process.env.PROXY_API_KEY = KEY;
  process.env.HYGIENE_GATE_KEY = "fixture-shared-gate";
  process.env.PROXY_NATIVE_ENGINE = "1";
  process.env.HYGIENE_GATE_MACHINES = "arch";
  // The fixture was recorded on forge. Unpinned, localMachine() is hostname(): on arch the
  // follower-hop row's origin "arch" is local and its held entry has no `machine`.
  process.env.HYGIENE_GATE_MACHINE = "forge";
  process.env.PLATE_ACTIVITY_CONFIG = join(root, "no-plate.json");
  delete process.env.HYGIENE_GATE_REMOTE;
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

const meta = (trigger: string) => ({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: trigger }) });
const user = (...content: unknown[]): ResponseInputItem => ({ type: "message", role: "user", content }) as ResponseInputItem;
const text = (t: string) => ({ type: "input_text", text: t });
const photo = (name: string) => ({ type: "input_image", image_url: `data:image/jpeg;base64,${Buffer.from(name).toString("base64")}`, detail: "auto" });
const env = user(text("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"));
const turn = (thread: string, content: unknown[], trigger = "composer"): ResponsesRequest =>
  ({ model: "opus", prompt_cache_key: thread, client_metadata: meta(trigger), input: [env, user(...content)] }) as ResponsesRequest;

type Route = (request: ResponsesRequest) => Promise<unknown>;
const hop = (path: string, request: ResponsesRequest, extra: Record<string, string>) =>
  handleRequest(
    new Request(`http://localhost:3456${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "x-hygiene-gate-hop": "1", "x-hygiene-gate-only": "1", ...extra },
      body: JSON.stringify(request),
    }),
    "127.0.0.1",
  ).then(async (r) => ({ status: r.status, body: await r.json() }));
const ROUTES: Record<string, Route> = {
  codex: (request) => gateRequest(request),
  "router-hop": (request) => hop("/hygiene/gate", request, {}),
  "follower-hop": (request) => hop("/hygiene/gate", request, { "x-hygiene-gate-machine": "arch" }),
  "follower-native-gate": (request) => hop("/hygiene/native-gate", request, { "x-hygiene-defer-delivery": "1" }),
  "native-prepare": (request) => gateRequest(request, { deferOutageDelivery: true }),
};

type Step = {
  at: [number, number];
  request?: ResponsesRequest;
  verdict?: typeof verdict;
  killSwitch?: boolean;
  flush?: boolean;
  /** Merged into the state on disk before the request. */
  patch?: Record<string, unknown>;
  /** A denial index entry for chat A (an agy ask engine). */
  askDenial?: boolean;
  /** The denial index cannot be read. */
  badIndex?: boolean;
  /** From here on this proxy follows a gate authority that is down. */
  follower?: boolean;
  /** The request is sent while a photo is being checked. */
  checking?: boolean;
};
const teeth = { kind: "teeth", confidence: 0.95, reason: "brushing" };
const iso = (ms: number) => new Date(ms).toISOString();
/** A 01:00 session past its deadline at 05:30, with a stale last read (00:30): a decision refreshes first. */
const gymDeadline = {
  gym: { plans: [{ id: "g1", start: iso(at(1, 0)), graceMin: 30, status: "planned", createdAt: iso(at(0, 10)), log: [] }], sessions: [], checkins: [], syncedAt: iso(at(0, 30)) },
};
const SCENARIOS: Record<string, Step[]> = {
  "ordinary text, clear": [{ at: [4, 30], request: turn(A, [text("hi")]) }],
  "ordinary text, armed (held)": [{ at: [5, 30], request: turn(A, [text("hi")]) }, { at: [5, 31], flush: true }],
  "a command (BYPASS) releases two chats": [
    { at: [5, 30], request: turn(A, [text("first")]) },
    { at: [5, 31], request: turn(B, [text("second")]) },
    { at: [5, 32], request: turn(A, [text("BYPASS maple river otter")]) },
    { at: [5, 33], flush: true },
  ],
  "a held message released by a photo in the same chat (note) and another chat (wake)": [
    { at: [5, 30], request: turn(A, [text("look at this")]) },
    { at: [5, 31], request: turn(B, [text("and this")]) },
    { at: [5, 40], verdict: teeth, request: turn(A, [text("look at this")]) },
    { at: [5, 41], verdict: teeth, request: { ...turn(A, []), input: [env, user(text("look at this")), { type: "message", role: "assistant", content: [{ type: "output_text", text: "locked" }] } as ResponseInputItem, user(photo("teeth-1"))] } as ResponsesRequest },
    { at: [5, 42], flush: true },
    { at: [5, 43], request: { ...turn(A, []), input: [env, user(text("look at this")), { type: "message", role: "assistant", content: [{ type: "output_text", text: "locked" }] } as ResponseInputItem, user(photo("teeth-1")), { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } as ResponseInputItem, user(text("thanks"))] } as ResponsesRequest },
  ],
  "a withheld proof replayed": [
    { at: [5, 40], verdict: teeth, request: turn(A, [photo("teeth-2")]) },
    { at: [5, 45], request: { ...turn(A, []), input: [env, user(photo("teeth-2")), { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } as ResponseInputItem, user(text("next"))] } as ResponsesRequest },
  ],
  "kill switch": [{ at: [5, 30], killSwitch: true, request: turn(A, [text("hi")]) }],
  "a non-human turn passes (reapply)": [{ at: [5, 30], request: turn(A, [text("<heartbeat>\n<automation_id>x</automation_id>")], "automation_heartbeat_scheduled") }],
  // r1 L2 (Darwin): the command saves a release can follow, and the ASK route.
  "MOVE (LATER 21:00) releases another chat's held message": [
    { at: [5, 30], request: turn(B, [text("waiting")]) },
    { at: [5, 31], request: turn(A, [text("LATER 21:00")]) },
    { at: [5, 32], flush: true },
    { at: [5, 33], request: turn(A, [text("after the move")]) },
  ],
  "DELAY releases another chat's held message": [
    { at: [5, 30], request: turn(B, [text("waiting")]) },
    { at: [5, 31], request: turn(A, [text("DELAY")]) },
    { at: [5, 32], flush: true },
  ],
  "ASK STATUS while armed": [{ at: [5, 30], request: turn(A, [text("ASK STATUS")]) }],
  // §17.2, the rest of the corpus (M3).
  "a gym deadline passed: the decision refreshes first": [{ at: [5, 30], patch: gymDeadline, request: turn(A, [text("hi")]) }],
  "checking reply during a slow photo check, refresh skipped": [{ at: [5, 30], patch: gymDeadline, checking: true, request: turn(A, [text("is it done?")]) }],
  "a non-human turn with a gym deadline: reapply, no refresh": [
    { at: [5, 30], patch: gymDeadline, request: turn(A, [text("<heartbeat>\n<automation_id>x</automation_id>")], "automation_heartbeat_scheduled") },
  ],
  "G4: kill switch + a matched ask denial entry": [{ at: [5, 30], killSwitch: true, askDenial: true, request: turn(A, [text("hi")]) }],
  "G4: kill switch + an unreadable ask index": [{ at: [5, 30], killSwitch: true, badIndex: true, request: turn(A, [text("hi")]) }],
  "G4: kill switch + an ask marker, the ask authority unreachable": [
    { at: [5, 30], killSwitch: true, follower: true, request: turn(A, [text("[hygiene-ask-delivery:dl-9] status")]) },
  ],
  "G4: a follower with the authority down (deliverForOutage)": [
    { at: [5, 30], follower: true, request: turn(A, [text("hi")]) },
    { at: [5, 31], follower: true, request: turn(B, [photo("teeth-3"), text("and a photo")]) },
  ],
  "positive control: disabled, unindexed ordinary input forwards": [{ at: [5, 30], killSwitch: true, request: turn(A, [text("plain words")]) }],
};

async function play(route: string, steps: Step[], dir: string, permitOpen = false) {
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  delete process.env.HYGIENE_GATE_REMOTE;
  writeFileSync(
    process.env.HYGIENE_GATE_STATE,
    JSON.stringify({ version: 1, startsAt: new Date(at(5, 0)).toISOString(), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [], notes: [], extraGatedTriggers: [] }),
  );
  resetGateCache();
  sent = [];
  gymReads = 0;
  // Each case starts with no read attempted (the refresh throttle is module state).
  setGymFetcher(async () => (gymReads++, { checkins: [], workouts: [] }));
  const answers: unknown[] = [];
  const markers: unknown[] = [];
  for (const step of steps) {
    clock = at(...step.at);
    verdict = step.verdict ?? { kind: "none", confidence: 0.9, reason: "no person" };
    if (step.killSwitch) writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE, "");
    if (step.patch) {
      const state = JSON.parse(readFileSync(process.env.HYGIENE_GATE_STATE, "utf8"));
      writeFileSync(process.env.HYGIENE_GATE_STATE, JSON.stringify({ ...state, ...step.patch }));
      resetGateCache();
    }
    if (step.askDenial) registerAskDenial(process.env.HYGIENE_GATE_STATE, { deliveryId: "dl-1", engineId: A, askId: "a1", slot: "teeth", generation: 1 });
    if (step.badIndex) writeFileSync(join(dir, "hygiene-ask-index.json"), "{bad");
    if (step.follower) process.env.HYGIENE_GATE_REMOTE = DEAD_AUTHORITY;
    if (permitOpen) {
      const file = permits!.readPermits(process.env.HYGIENE_GATE_STATE);
      permits!.grantPermit(file, { kind: "lookup", shas: [] });
      permits!.writePermits(process.env.HYGIENE_GATE_STATE, file);
    }
    const send = () => ROUTES[route](structuredClone(step.request!));
    if (step.request) answers.push(step.checking ? await whileChecking(process.env.HYGIENE_GATE_STATE, send) : await send());
    if (step.flush) await flushWakes();
    if (permitOpen) markers.push(permits!.readPermits(process.env.HYGIENE_GATE_STATE).hold);
  }
  await flushWakes();
  delete process.env.HYGIENE_GATE_REMOTE;
  // A non-conflicting permit never holds a save.
  if (permitOpen) expect({ route, markers }).toEqual({ route, markers: steps.map(() => null) });
  const state = JSON.parse(readFileSync(process.env.HYGIENE_GATE_STATE, "utf8"));
  // The one new field (dhg3 C2); everything else must match.
  for (const note of state.notes ?? []) delete note.covers;
  const heldPath = join(dir, "hygiene-held.json");
  return { answers, state, held: existsSync(heldPath) ? readFileSync(heldPath, "utf8") : null, sent: [...sent], gymReads };
}

/** The held store with its wakes in id order (see the header), less each hold's new random `id` (M2, r2 B-H2). */
const heldView = (raw: string | null) => {
  if (raw === null) return null;
  const store = JSON.parse(raw);
  store.wakes.sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id));
  for (const held of store.held ?? []) delete held.id;
  return store;
};

/** The gym unlock clause, old wording or new (see the header). */
const gymClause = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll("log a gym session in Uplifting (Start and Finish at the gym, or send a photo taken at the gym with location on)", "<gym unlock>")
      .replace(/finish a workout at the gym in Uplifting \([^)]*\)/g, "<gym unlock>"),
  );

/** The checking reply before hygiene-checking-text-no-photo, as the fixture recorded it. */
const LEGACY_CHECKING_TEXT = "📸 photo received, checking. This message is held; the chat wakes on its own once the gate unlocks.";
/** One side's checking reply as a placeholder (see the header), counting the hits. */
const checkingText = (value: unknown, exact: string, hits: { n: number }) => {
  const needle = JSON.stringify(exact).slice(1, -1);
  const raw = JSON.stringify(value);
  hits.n += raw.split(needle).length - 1;
  return JSON.parse(raw.replaceAll(needle, "<checking reply>"));
};

test("X-1: decisions, saved state, the held store and the wakes sent match the legacy code on all routes", async () => {
  setGateDeps({
    now: () => clock,
    baseUrl: "http://127.0.0.1:3456",
    bypassWords: () => "maple river otter",
    wake: async (wake) => (sent.push(wake), "sent"),
    classify: async () => verdict as never,
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
    archive: () => "/dev/null",
  });
  const record = process.env.X1_RECORD;
  if (!record) permits = await import("../src/hygiene-permits");
  const outputs: Record<string, unknown> = {};
  const withPermit: Record<string, unknown> = {};
  let n = 0;
  for (const route of Object.keys(ROUTES))
    for (const [name, steps] of Object.entries(SCENARIOS)) {
      outputs[`${route} / ${name}`] = await play(route, steps, join(root, `case-${++n}`));
      if (!record) withPermit[`${route} / ${name}`] = await play(route, steps, join(root, `case-${++n}`), true);
    }
  if (record) {
    writeFileSync(record, `${JSON.stringify(outputs, null, 1)}\n`);
    return;
  }
  const legacy = JSON.parse(readFileSync(FIXTURE, "utf8"));
  expect(Object.keys(outputs).sort()).toEqual(Object.keys(legacy).sort());
  const liveHits = { n: 0 };
  const legacyHits = { n: 0 };
  for (const [permit, results] of [["no permit", outputs], ["permit open", withPermit]] as const)
    for (const key of Object.keys(legacy)) {
      const now = results[key] as { held: string | null };
      expect(checkingText(gymClause({ key, permit, ...now, held: heldView(now.held) }), CHECKING_TEXT, liveHits)).toEqual(
        checkingText(gymClause({ key, permit, ...legacy[key], held: heldView(legacy[key].held) }), LEGACY_CHECKING_TEXT, legacyHits),
      );
    }
  // The mask must not pass by masking nothing: both wordings were seen, equally often.
  expect(legacyHits.n).toBeGreaterThan(0);
  expect(liveHits.n).toBe(legacyHits.n);
}, 120_000);
