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
 * - with PEER_SERVE=1 (dhg3 M3, P-16b's follower decision R): this copy also serves the proxy
 *   (app.ts) on a free port, written to `${PEER_READY}.port`. It queues X (b1) at once, then waits
 *   until a follower's `/hygiene/native-gate` decision R has queued behind X, then queues Y (b2):
 *   B's queue is X, R, Y. Only X and Y pause; R's own save (a hold) does not.
 * - `ticket` (dhg3 M3, T-10): a follower (HYGIENE_GATE_REMOTE = PEER_BASE) sends one outage
 *   ticket PEER_TICKET for key PEER_KEY with `sendOutageTicket`; writes `{ok, ms}` to PEER_READY.
 * - `image` (dhg3 M4, R2-M2): stores the JPEG-headed image named PEER_IMAGE with `admitImage` under
 *   the bound PEER_LIMITS (`count,bytes`). After its scan and bound check, before its write, it
 *   writes PEER_READY and sleeps PEER_HOLD_MS; then writes its answer to `${PEER_READY}.done`.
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
  const serve = process.env.PEER_SERVE === "1";
  const count = serve ? 2 : Number(env("PEER_SAVES"));
  let n = 0;
  let ours = false;
  if (process.env.PEER_PAUSE === "save")
    setRunTestHooks({
      beforeSave: () => {
        if (!ours) return;
        const k = ++n;
        writeFileSync(`${env("PEER_READY")}.${k}`, String(process.pid));
        while (!existsSync(`${env("PEER_RESUME")}.${k}`)) Bun.sleepSync(10);
      },
    });
  const iso = (ms: number) => new Date(ms).toISOString();
  const save = (i: number) =>
    testOnlyRunInternals.serialized(async () => {
      const state = loadState() as GateState;
      const debt = { id: `b${i + 1}`, at: iso(clock - 60_000), skipped: [], items: [], status: "penance", ruledAt: iso(clock - 60_000), penance: { description: "x", setAt: iso(clock - 60_000) } };
      ours = true;
      try {
        testOnlyRunInternals.saveState({ ...state, debts: [...state.debts, debt as never] });
      } finally {
        ours = false;
      }
    });
  let runs: Promise<void>[];
  let stopServer = () => {};
  if (serve) {
    const x = save(0);
    const { handleRequest } = await import("../../src/app");
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request, s) => handleRequest(request, s.requestIP(request)?.address) });
    stopServer = () => void server.stop();
    // The Host check and the follower's hop both use the configured service PORT.
    process.env.PORT = String(server.port);
    writeFileSync(`${env("PEER_READY")}.port`, String(server.port));
    while (testOnlyRunInternals.queued() < 2) await Bun.sleep(5);
    runs = [x, save(1)];
  } else runs = Array.from({ length: count }, (_, i) => save(i));
  await Promise.all(runs);
  // When B's last run ended: the test's "no grant before" bound (P-16b R).
  writeFileSync(`${env("PEER_READY")}.drained`, String(Date.now()));
  stopServer();
  // Let the queue-empty step (unregister, clear) finish before saying so.
  await Bun.sleep(200);
  ready();
} else if (mode === "ticket") {
  const { sendOutageTicket } = await import("../../src/hygiene-remote");
  const start = Date.now();
  const ok = await sendOutageTicket(env("PEER_BASE"), env("PEER_TICKET"), [env("PEER_KEY")]);
  writeFileSync(env("PEER_READY"), JSON.stringify({ ok, ms: Date.now() - start }));
} else if (mode === "image") {
  const { createHash } = await import("node:crypto");
  const { admitImage, setImageStoreLimitsForTests, setImageStoreTestHooks } = await import("../../src/hygiene-admit");
  const [count, bytes] = env("PEER_LIMITS").split(",").map(Number);
  setImageStoreLimitsForTests({ count, bytes });
  setImageStoreTestHooks({
    scanned: () => {
      ready();
      Bun.sleepSync(Number(env("PEER_HOLD_MS")));
    },
  });
  const image = Buffer.from(`\xff\xd8\xff${env("PEER_IMAGE")}`, "latin1");
  let answer: unknown;
  try {
    answer = admitImage(createHash("sha256").update(image).digest("hex"), image);
  } catch (error) {
    answer = { threw: (error as Error).message };
  }
  writeFileSync(`${env("PEER_READY")}.done`, JSON.stringify(answer));
} else throw new Error(`peer: unknown mode ${mode}`);
