/**
 * dhg3 M1 must-fix items (r5 lane confirmations MF1-MF3), written before the run core.
 *
 * A run's release is planned in place and applied at the run's end (DONE); a run whose
 * staged save fails at the commit ends at FAILED. These pin what each end must do:
 * - MF1: FAILED re-derives a release with the authority's time at FAILED, never the plan's.
 * - MF2: FAILED releases other chats from the committed state, whatever the rename count,
 *   and never the current chat's entries, whose note did not commit.
 * - MF3: DONE contains each effect: a release that throws keeps the rewritten response
 *   (with its held note), never the outage forward.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zonedTime } from "../src/hygiene";
import { flushWakes, gateRequest, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

// The run core's test seams; absent before M1, so these tests fail on behaviour, not on import.
type Hooks = { beforeCommit?: () => void | Promise<void>; commitWrite?: () => void };
const runModule = (await import("../src/hygiene-run").catch(() => null)) as null | { setRunTestHooks(h: Hooks): void };
const setHooks = (h: Hooks) => runModule?.setRunTestHooks(h);

const DAY = "2026-10-08";
const at = (time: string) => {
  const [h, m, s = 0] = time.split(":").map(Number);
  return zonedTime(DAY, h * 60 + m) + s * 1000;
};
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const B = "01a15cc2-0000-7000-8000-000000000001";

let directory = "";
let run = 0;
let clock = at("04:59");
let wakes: Array<{ id: string; thread: string; text: string }> = [];
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-run-mf-"));
  for (const key of ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR"]) saved[key] = process.env[key];
});
afterAll(() => {
  setGateDeps({});
  resetGateCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

const statePath = () => process.env.HYGIENE_GATE_STATE!;
const heldPath = () => join(dirname(statePath()), "hygiene-held.json");
const permitLock = () => join(dirname(statePath()), "hygiene-permits.lock");

beforeEach(() => {
  run++;
  const dir = join(directory, `state-${run}`);
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(directory, `disabled-${run}`);
  clock = at("04:59");
  wakes = [];
  setHooks({});
  setGateDeps({
    now: () => clock,
    baseUrl: "http://127.0.0.1:3456",
    bypassWords: () => "maple river otter",
    wake: async (wake) => {
      wakes.push(wake);
      return "sent";
    },
    classify: async () => ({ kind: "none", confidence: 0.9, reason: "no person" }),
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
  });
  // First arm 05:00: the gate is clear until then, and armed (morning teeth) from then.
  writeFileSync(
    statePath(),
    JSON.stringify({
      version: 1,
      startsAt: new Date(at("05:00")).toISOString(),
      images: [],
      filled: {},
      bypass: { count: 0, until: null, history: [] },
      debts: [],
      notes: [],
      extraGatedTriggers: [],
    }),
  );
  // Left held by an earlier lock: h1, h2 in chat A; h3 in chat B.
  const held = (thread: string, key: string, text: string) => ({ thread, key, at: new Date(at("04:30")).toISOString(), text, attachments: 0 });
  writeFileSync(heldPath(), JSON.stringify({ held: [held(A, "k1", "first held in A"), held(A, "k2", "second held in A"), held(B, "k3", "held in B")], wakes: [] }));
  resetGateCache();
});

afterEach(async () => {
  setHooks({});
  await flushWakes();
  setGateDeps({});
  resetGateCache();
});

const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const user = (text: string): ResponseInputItem => ({ type: "message", role: "user", content: [{ type: "input_text", text }] }) as ResponseInputItem;
const env = user("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>");
const turnInA = (): ResponsesRequest => ({ model: "opus", prompt_cache_key: A, client_metadata: meta, input: [env, user("a new message in A")] }) as ResponsesRequest;

const heldKeys = () => (JSON.parse(readFileSync(heldPath(), "utf8")).held as Array<{ thread: string; key: string }>).map((h) => `${h.thread === A ? "A" : "B"}/${h.key}`).sort();
const wakesFor = (thread: string) => wakes.filter((w) => w.thread === thread);

/** Holds `path` from another process (a kernel flock, as a peer proxy copy would) for `ms`. */
async function holdFromPeer(path: string, ms: number): Promise<{ exited: Promise<number> }> {
  const child = Bun.spawn(["flock", "-x", path, "-c", `echo locked; sleep ${ms / 1000}`], { stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  expect(new TextDecoder().decode(value)).toContain("locked");
  reader.releaseLock();
  // Wrapped: an async function returning the promise itself would wait for the peer to exit.
  return { exited: child.exited };
}

/** The forward turn's save stages (the permit lock is busy) and its commit write fails. */
async function failingCommit(beforeCommit?: () => void) {
  setHooks({
    beforeCommit,
    commitWrite: () => {
      throw new Error("ENOSPC: injected commit failure");
    },
  });
  return holdFromPeer(permitLock(), 300);
}

for (const [route, origin] of [["Codex gateRequest", {}], ["native prepare's gateRequest", { deferOutageDelivery: true }]] as const) {
  test(`MF3 (${route}): a release that throws at DONE keeps the forward and its held note, never the outage forward`, async () => {
    // The held store's lock is busy past withLock's 2 s twice over: DONE's settle and then
    // applyRelease both throw (and are contained).
    const peer = await holdFromPeer(`${heldPath()}.lock`, 4500);
    const decision = await gateRequest(turnInA(), origin);
    expect(decision.action).toBe("forward");
    if (decision.action !== "forward") return;
    expect(decision.gateUnavailable).toBeUndefined();
    const body = JSON.stringify(decision.request);
    expect(body).toContain("hygiene-gate-note");
    expect(body).toContain("first held in A");
    expect(body).toContain("second held in A");
    expect(body).not.toContain("held in B");
    await peer.exited;
    // The note committed with what it covers: a flush drops h1 and h2 and wakes nobody for them.
    await flushWakes();
    expect(heldKeys()).toEqual(["B/k3"]);
    expect(wakesFor(A)).toHaveLength(0);
  }, 15_000);
}

test("MF2: a failed commit with no earlier rename still releases other chats from the committed state, never the current chat's", async () => {
  const peer = await failingCommit();
  const decision = await gateRequest(turnInA());
  await peer.exited;
  // :1649 has no local catch: the commit error reaches gateRequest's outer fail-open, as today.
  expect(decision.action).toBe("forward");
  if (decision.action !== "forward") return;
  expect(decision.gateUnavailable).toBe(true);
  expect(JSON.stringify(decision.request)).not.toContain("hygiene-gate-note");
  await flushWakes();
  // The disk was clear before the run: B is released once; A's note never reached disk, so h1, h2 stay held.
  expect(wakesFor(B)).toHaveLength(1);
  expect(wakesFor(B)[0].text).toContain("held in B");
  expect(wakesFor(A)).toHaveLength(0);
  expect(heldKeys()).toEqual(["A/k1", "A/k2"]);
  await flushWakes();
  expect(wakesFor(B)).toHaveLength(1);
});

test("MF1: the morning boundary crossed between plan and FAILED releases nothing", async () => {
  clock = at("04:59:50");
  const peer = await failingCommit(() => {
    clock = at("05:00:05");
  });
  const decision = await gateRequest(turnInA());
  await peer.exited;
  expect(decision.action).toBe("forward");
  await flushWakes();
  expect(wakes).toHaveLength(0);
  expect(heldKeys()).toEqual(["A/k1", "A/k2", "B/k3"]);
});

test("MF1: a bypass that expires between plan and FAILED releases nothing", async () => {
  // Armed since 05:00 (morning teeth), BYPASS open until 06:10.
  const state = JSON.parse(readFileSync(statePath(), "utf8"));
  state.bypass = { count: 1, until: new Date(at("06:10")).toISOString(), history: [new Date(at("05:40")).toISOString()] };
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
  clock = at("06:09:50");
  const peer = await failingCommit(() => {
    clock = at("06:10:05");
  });
  await gateRequest(turnInA());
  await peer.exited;
  await flushWakes();
  expect(wakes).toHaveLength(0);
  expect(heldKeys()).toEqual(["A/k1", "A/k2", "B/k3"]);
});

test("MF1 control: with no boundary crossed, FAILED releases B once", async () => {
  clock = at("04:59:50");
  const peer = await failingCommit(() => {
    clock = at("04:59:55");
  });
  await gateRequest(turnInA());
  await peer.exited;
  await flushWakes();
  expect(wakesFor(B)).toHaveLength(1);
  expect(heldKeys()).toEqual(["A/k1", "A/k2"]);
});
