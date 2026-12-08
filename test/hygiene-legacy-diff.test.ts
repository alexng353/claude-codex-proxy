/**
 * dhg3 X-1 (no-permit rows): the gate's decisions are byte-identical after the run core.
 *
 * The same recorded scenarios run through five routes: Codex `gateRequest`, the router's and
 * a follower's `/hygiene/gate` hop, the follower's `/hygiene/native-gate`, and native
 * prepare's `gateRequest(..., {deferOutageDelivery})`. Each step's answer, the saved state
 * (minus the new `covers` field), the held store and every wake sent, in send order, are
 * compared with the outputs of the code before the run core (0314ae4), recorded in
 * fixtures/x1-legacy-0314ae4.json by running this file there with X1_RECORD=<path>.
 *
 * One known difference: the store's `wakes` array is compared in id order. A release now
 * applies at the run's end, so its unlock wakes are appended after a photo notice the same
 * run queued at its rename; before, they came first. Every entry, and the send order, is
 * unchanged (r4 reader Jason L2).
 * The rows with an open permit come with the full corpus (M3).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { zonedTime } from "../src/hygiene";
import { flushWakes, gateRequest, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const FIXTURE = join(import.meta.dir, "fixtures", "x1-legacy-0314ae4.json");
const DAY = "2026-10-08";
const at = (h: number, m: number) => zonedTime(DAY, h * 60 + m);
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const B = "01a15cc2-0000-7000-8000-000000000001";
const KEY = "x1-test-key";

let root = "";
let clock = at(5, 30);
let verdict = { kind: "none", confidence: 0.9, reason: "no person" };
let sent: Array<{ id: string; thread: string; machine?: string; text: string }> = [];
const saved: Record<string, string | undefined> = {};
const ENV = ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "PROXY_API_KEY", "PROXY_NATIVE_ENGINE", "HYGIENE_GATE_REMOTE", "HYGIENE_GATE_MACHINES", "HYGIENE_GATE_MACHINE", "PLATE_ACTIVITY_CONFIG"];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hygiene-x1-"));
  for (const key of ENV) saved[key] = process.env[key];
  process.env.PROXY_API_KEY = KEY;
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

type Step = { at: [number, number]; request?: ResponsesRequest; verdict?: typeof verdict; killSwitch?: boolean; flush?: boolean };
const teeth = { kind: "teeth", confidence: 0.95, reason: "brushing" };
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
};

async function play(route: string, steps: Step[], dir: string) {
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  writeFileSync(
    process.env.HYGIENE_GATE_STATE,
    JSON.stringify({ version: 1, startsAt: new Date(at(5, 0)).toISOString(), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [], notes: [], extraGatedTriggers: [] }),
  );
  resetGateCache();
  sent = [];
  const answers: unknown[] = [];
  for (const step of steps) {
    clock = at(...step.at);
    verdict = step.verdict ?? { kind: "none", confidence: 0.9, reason: "no person" };
    if (step.killSwitch) writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE, "");
    if (step.request) answers.push(await ROUTES[route](structuredClone(step.request)));
    if (step.flush) await flushWakes();
  }
  await flushWakes();
  const state = JSON.parse(readFileSync(process.env.HYGIENE_GATE_STATE, "utf8"));
  // The one new field (dhg3 C2); everything else must match.
  for (const note of state.notes ?? []) delete note.covers;
  const heldPath = join(dir, "hygiene-held.json");
  return { answers, state, held: existsSync(heldPath) ? readFileSync(heldPath, "utf8") : null, sent: [...sent] };
}

/** The held store with its wakes in id order (see the header), less each hold's new random `id` (M2, r2 B-H2). */
const heldView = (raw: string | null) => {
  if (raw === null) return null;
  const store = JSON.parse(raw);
  store.wakes.sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id));
  for (const held of store.held ?? []) delete held.id;
  return store;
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
  const outputs: Record<string, unknown> = {};
  let n = 0;
  for (const route of Object.keys(ROUTES))
    for (const [name, steps] of Object.entries(SCENARIOS)) outputs[`${route} / ${name}`] = await play(route, steps, join(root, `case-${++n}`));
  const record = process.env.X1_RECORD;
  if (record) {
    writeFileSync(record, `${JSON.stringify(outputs, null, 1)}\n`);
    return;
  }
  const legacy = JSON.parse(readFileSync(FIXTURE, "utf8"));
  expect(Object.keys(outputs).sort()).toEqual(Object.keys(legacy).sort());
  for (const key of Object.keys(legacy)) {
    const now = outputs[key] as { held: string | null };
    expect({ key, ...now, held: heldView(now.held) }).toEqual({ key, ...legacy[key], held: heldView(legacy[key].held) });
  }
}, 60_000);
