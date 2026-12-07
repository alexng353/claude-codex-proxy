import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coldRecreates, type UsageTurn, type WorkerEvent } from "../src/worker-events";

/**
 * A fake Claude CLI that answers each line. "slow turn" takes 400 ms; "then exit"
 * answers and then quits by itself.
 */
async function fakeCli(root: string) {
  const fake = join(root, "fake.mjs");
  await writeFile(fake, `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  if (line.includes("slow turn")) await new Promise((resolve) => setTimeout(resolve, 400));
  const output = { text: "done for now", tool_calls: [] };
  console.log(JSON.stringify({ type: "result", is_error: false, structured_output: output,
    usage: { input_tokens: 15, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000, output_tokens: 40 } }));
  if (line.includes("then exit")) process.exit(0);
}
`);
  await chmod(fake, 0o755);
  return fake;
}

const KEYS = ["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "CLAUDE_SESSION_IDLE_MS", "CLAUDE_MAX_IDLE_WORKERS", "CLAUDE_TIMEOUT_MS"];

async function withProxy<T>(body: (state: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "worker-events-"));
  const state = join(root, "state");
  await mkdir(join(root, "base"), { recursive: true });
  await mkdir(state, { recursive: true });
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  process.env.CLAUDE_BIN = await fakeCli(root);
  process.env.CLAUDE_CONFIG_DIR = join(root, "base");
  process.env.PROXY_STATE_DIR = state;
  const { closeIdleWorkers } = await import("../src/claude");
  const { resetAccountState } = await import("../src/accounts");
  try {
    return await body(state);
  } finally {
    closeIdleWorkers();
    resetAccountState();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const events = async (state: string): Promise<WorkerEvent[]> => {
  const path = join(state, "worker-events.jsonl");
  return existsSync(path) ? (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const closes = async (state: string) => (await events(state)).filter((event) => event.kind === "close");
const launches = async (state: string) => (await events(state)).filter((event) => event.kind === "launch");
/** Close lines are written synchronously, but process-exit waits for the CLI; poll a little. */
async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 100 && !ok(value); i++) {
    await Bun.sleep(20);
    value = await read();
  }
  return value;
}

const turn = async (thread: string, text = "do the thing") =>
  (await import("../src/claude")).runClaude({ model: "sonnet", input: text, prompt_cache_key: thread });

test("a launch line names the chat, session and account; an idle expiry closes with its idle time", async () => {
  await withProxy(async (state) => {
    process.env.CLAUDE_SESSION_IDLE_MS = "50";
    const thread = crypto.randomUUID();
    await turn(thread);
    const [launch] = await launches(state);
    expect(launch).toMatchObject({ kind: "launch", thread, model: "sonnet", parallel: 0 });
    expect(typeof (launch as { session: string }).session).toBe("string");
    const [close] = await until(() => closes(state), (list) => list.length > 0);
    expect(close).toMatchObject({ reason: "idle-expiry", thread, worker: launch!.worker, turns: 1 });
    expect((close as { idle_ms: number }).idle_ms).toBeGreaterThanOrEqual(40);
  });
});

test("the oldest idle worker over the cap closes as evicted", async () => {
  await withProxy(async (state) => {
    process.env.CLAUDE_MAX_IDLE_WORKERS = "1";
    const first = crypto.randomUUID();
    await turn(first);
    await turn(crypto.randomUUID());
    expect(await closes(state)).toMatchObject([{ reason: "evicted", thread: first }]);
  });
});

test("a drain closes idle workers as shutdown, once each", async () => {
  await withProxy(async (state) => {
    const thread = crypto.randomUUID();
    await turn(thread);
    const { closeIdleWorkers } = await import("../src/claude");
    closeIdleWorkers();
    closeIdleWorkers();
    expect(await closes(state)).toMatchObject([{ reason: "shutdown", thread }]);
  });
});

test("a parked worker on a limited account closes as account-unavailable when the chat comes back", async () => {
  await withProxy(async (state) => {
    const { listAccounts, markLimited, resetAccountState } = await import("../src/accounts");
    const thread = crypto.randomUUID();
    await turn(thread);
    for (const account of listAccounts()) markLimited(account, Date.now() + 60_000);
    // Claiming runs before the account is picked; the limit is then lifted for the new worker.
    const { runClaude } = await import("../src/claude");
    const next = runClaude({
      model: "sonnet",
      input: [{ role: "user", content: "do the thing" }, { role: "assistant", content: "done for now" }, { role: "user", content: "next" }],
      prompt_cache_key: thread,
    }).catch(() => undefined);
    resetAccountState();
    await next;
    expect((await closes(state)).map((close) => close.reason)).toContain("account-unavailable");
  });
});

test("a CLI that quits by itself is logged as process-exit", async () => {
  await withProxy(async (state) => {
    const thread = crypto.randomUUID();
    await turn(thread, "answer then exit");
    const list = await until(() => closes(state), (value) => value.length > 0);
    expect(list).toMatchObject([{ reason: "process-exit", thread }]);
  });
});

test("a run past CLAUDE_TIMEOUT_MS closes as timeout, not as the later generic error", async () => {
  await withProxy(async (state) => {
    process.env.CLAUDE_TIMEOUT_MS = "100";
    const thread = crypto.randomUUID();
    await expect(turn(thread, "slow turn")).rejects.toThrow();
    const first = (await closes(state)).find((close) => close.thread === thread);
    expect(first).toMatchObject({ reason: "timeout", idle_ms: null });
  });
});

test("a second worker launched while the chat's first is mid-turn counts as parallel", async () => {
  await withProxy(async (state) => {
    const thread = crypto.randomUUID();
    const { runClaude } = await import("../src/claude");
    const slow = runClaude({ model: "sonnet", input: "slow turn", prompt_cache_key: thread });
    await until(() => launches(state), (list) => list.length > 0);
    await runClaude({ model: "sonnet", input: "other work", prompt_cache_key: thread });
    await slow;
    // Both now park idle: a third new worker beside them runs alone.
    await runClaude({ model: "sonnet", input: "fresh start", prompt_cache_key: thread });
    expect((await launches(state)).map((launch) => (launch as { parallel: number }).parallel)).toEqual([0, 1, 0]);
  });
});

test("telemetry that can't be written never fails a turn", async () => {
  await withProxy(async (state) => {
    await mkdir(join(state, "worker-events.jsonl"));
    expect((await turn(crypto.randomUUID())).text).toBe("done for now");
  });
});

test("cold recreates are split by why the chat's previous worker went away", () => {
  const t0 = 1_000_000;
  const warm = { cacheRead: 50_000, cacheWrite: 1_000 };
  const cold = { cacheRead: 600, cacheWrite: 100_000 };
  const turns: UsageTurn[] = [
    { ts: t0, thread: "a", worker: "w1", workerTurn: 1, ...cold, costUsd: 1 },
    // w1 expired; w2 recreated 10 min later, cold.
    { ts: t0 + 600_000, thread: "a", worker: "w2", workerTurn: 1, ...cold, costUsd: 2 },
    // w3 ran beside w2: parallel, cold.
    { ts: t0 + 601_000, thread: "a", worker: "w3", workerTurn: 1, ...cold, costUsd: 3 },
    // w2 continues: not a recreate.
    { ts: t0 + 602_000, thread: "a", worker: "w2", workerTurn: 2, ...warm, costUsd: 0.1 },
    // Recreated after over an hour: outside the window.
    { ts: t0 + 602_000 + 3_700_000, thread: "a", worker: "w4", workerTurn: 1, ...cold, costUsd: 4 },
    // Another chat: recreated warm after a failover (resumed): a recreate, not cold.
    { ts: t0, thread: "b", worker: "x1", workerTurn: 1, ...cold, costUsd: 1 },
    { ts: t0 + 1_000, thread: "b", worker: "x2", workerTurn: 1, ...warm, costUsd: 0.1 },
    // A chat with no close logged (before step 1).
    { ts: t0, thread: "c", worker: "y1", workerTurn: 1, ...warm, costUsd: 0.1 },
    { ts: t0 + 1_000, thread: "c", worker: "y2", workerTurn: 1, ...cold, costUsd: 5 },
  ];
  const close = (worker: string, thread: string, ts: number, reason: "idle-expiry" | "failover") =>
    ({ kind: "close", ts, worker, thread, session: worker, account: "a", reason, idle_ms: 0, turns: 1, age_ms: 0 }) as const;
  const launch = (worker: string, thread: string, ts: number, parallel: number) =>
    ({ kind: "launch", ts, worker, thread, session: worker, account: "a", model: "m", parallel }) as const;
  const events: WorkerEvent[] = [
    // An older worker of the chat, unrelated to w2's recreate.
    { ...close("w0", "a", t0 - 100_000, "failover") },
    close("w1", "a", t0 + 500_000, "idle-expiry"),
    launch("w2", "a", t0 + 599_000, 0),
    launch("w3", "a", t0 + 600_500, 1),
    close("x1", "b", t0 + 500, "failover"),
  ];
  const report = coldRecreates(turns, events);
  expect(report.recreates).toBe(4);
  expect(report.cold).toBe(3);
  expect(report.coldUsd).toBe(10);
  expect(report.byReason).toEqual({
    "idle-expiry": { cold: 1, usd: 2 },
    parallel: { cold: 1, usd: 3 },
    unknown: { cold: 1, usd: 5 },
  });
  // The window's start: earlier turns are context only.
  expect(coldRecreates(turns, events, 3_600_000, t0 + 600_500).cold).toBe(1);
});
