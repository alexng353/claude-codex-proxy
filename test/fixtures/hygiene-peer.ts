/**
 * A second proxy copy for the two-process run-core tests (dhg3 M1, round 2). It runs one
 * gate operation against the state in HYGIENE_GATE_STATE with the clock at PEER_CLOCK_MS,
 * and stops at a chosen point:
 * - `settle`: settleFences, paused until PEER_RESUME exists (PEER_READY is written when it
 *   pauses) at PEER_PAUSE: `peek` (default; after its unlocked reads, before the store lock)
 *   or `read` (under the store lock, after it read the state bytes);
 * - `flush`: the gate's flushWakes (re-queues a bedtime request), then blocks at its run's
 *   DONE after the rename (PEER_READY written), waiting to be SIGKILLed;
 * - `turn`: one Codex turn in PEER_THREAD with text PEER_TEXT, blocked at DONE the same way.
 * - `saves` (dhg3 M2, P-8/P-16/P-16b): queues PEER_SAVES arming saves (an open penance each,
 *   ids b1, b2 ...) on this copy's `serialized` queue at once. With PEER_PAUSE=save each save
 *   pauses at its start: it writes `${PEER_READY}.<n>` and waits for `${PEER_RESUME}.<n>`.
 *   PEER_READY is written when the queue is empty.
 */
import { existsSync, writeFileSync } from "node:fs";
import { flushWakes, gateRequest, loadState, setGateDeps, statePath, testOnlyRunInternals } from "../../src/hygiene-gate";
import type { GateState } from "../../src/hygiene";
import { setRunTestHooks } from "../../src/hygiene-run";
import { setSettleTestHook, settleFences } from "../../src/hygiene-wake";
import type { ResponsesRequest } from "../../src/types";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`peer: ${name} is required`);
  return value;
};
const clock = Number(env("PEER_CLOCK_MS"));
setGateDeps({
  now: () => clock,
  wake: async () => "retry",
  bypassWords: () => "maple river otter",
  classify: async () => ({ kind: "none", confidence: 0.9, reason: "no person" }) as never,
  dhash: async () => null,
  captureTime: async () => null,
});
const ready = () => writeFileSync(env("PEER_READY"), String(process.pid));
const blockForever = () => {
  ready();
  for (;;) Bun.sleepSync(1000);
};

const mode = process.argv[2];
if (mode === "settle") {
  let paused = false;
  const pauseAt = process.env.PEER_PAUSE ?? "peek";
  setSettleTestHook((at) => {
    if (paused || at !== pauseAt) return;
    paused = true;
    ready();
    while (!existsSync(env("PEER_RESUME"))) Bun.sleepSync(10);
  });
  settleFences(statePath());
} else if (mode === "flush") {
  setRunTestHooks({ beforeDone: blockForever });
  await flushWakes();
} else if (mode === "turn") {
  setRunTestHooks({ beforeDone: blockForever });
  const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
  const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  await gateRequest({
    model: "opus",
    prompt_cache_key: env("PEER_THREAD"),
    client_metadata: meta,
    input: [user("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"), user(env("PEER_TEXT"))],
  } as unknown as ResponsesRequest);
} else if (mode === "saves") {
  const count = Number(env("PEER_SAVES"));
  let n = 0;
  if (process.env.PEER_PAUSE === "save")
    setRunTestHooks({
      beforeSave: () => {
        const k = ++n;
        writeFileSync(`${env("PEER_READY")}.${k}`, String(process.pid));
        while (!existsSync(`${env("PEER_RESUME")}.${k}`)) Bun.sleepSync(10);
      },
    });
  const iso = (ms: number) => new Date(ms).toISOString();
  const runs = Array.from({ length: count }, (_, i) =>
    testOnlyRunInternals.serialized(async () => {
      const state = loadState() as GateState;
      const debt = { id: `b${i + 1}`, at: iso(clock - 60_000), skipped: [], items: [], status: "penance", ruledAt: iso(clock - 60_000), penance: { description: "x", setAt: iso(clock - 60_000) } };
      testOnlyRunInternals.saveState({ ...state, debts: [...state.debts, debt as never] });
    }),
  );
  await Promise.all(runs);
  // Let the queue-empty step (unregister, clear) finish before saying so.
  await Bun.sleep(200);
  ready();
} else throw new Error(`peer: unknown mode ${mode}`);
