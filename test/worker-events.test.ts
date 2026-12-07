import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coldRecreates, type UsageTurn, type WorkerEvent } from "../src/worker-events";

/**
 * A fake Claude CLI that answers each line. "slow turn" takes 400 ms; "then exit"
 * answers and then quits by itself. On the default account (not `spare`): "auth expire"
 * exits with an expired-OAuth error on stderr; "too long" fails the first launch with
 * Claude's prompt-too-long error. "bad tool" keeps calling a tool that doesn't exist.
 */
async function fakeCli(root: string) {
  const fake = join(root, "fake.mjs");
  await writeFile(fake, `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const spare = process.env.CLAUDE_CONFIG_DIR.endsWith("/spare");
const marker = ${JSON.stringify(join(root, "too-long.done"))};
let badTool = false;
for await (const line of createInterface({ input: process.stdin })) {
  if (line.includes("slow turn")) await new Promise((resolve) => setTimeout(resolve, 400));
  if (!spare && line.includes("auth expire")) {
    console.error("Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.");
    process.exit(1);
  }
  if (line.includes("too long") && !existsSync(marker)) {
    writeFileSync(marker, "1");
    console.log(JSON.stringify({ type: "result", is_error: true, result: "Prompt is too long: 250,000 tokens > 200,000 maximum" }));
    continue;
  }
  if (line.includes("bad tool")) badTool = true;
  const output = badTool ? { text: "", tool_calls: [{ name: "nope", arguments: "{}" }] } : { text: "done for now", tool_calls: [] };
  console.log(JSON.stringify({ type: "result", is_error: false, structured_output: output,
    usage: { input_tokens: 15, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000, output_tokens: 40 } }));
  if (line.includes("then exit")) process.exit(0);
}
`);
  await chmod(fake, 0o755);
  return fake;
}

const KEYS = [
  "CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "CLAUDE_SESSION_IDLE_MS", "CLAUDE_MAX_IDLE_WORKERS", "CLAUDE_TIMEOUT_MS",
  "WORKER_EVENTS_MAX_QUEUE", "WORKER_EVENTS_MAX_BYTES",
];

async function withProxy<T>(body: (state: string, root: string) => Promise<T>): Promise<T> {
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
    return await body(state, root);
  } finally {
    closeIdleWorkers();
    resetAccountState();
    // Nothing a test queued may land in the next test's state dir.
    const module = (await import("../src/worker-events")) as Record<string, any>;
    if (module.workerEventsTestHooks) module.workerEventsTestHooks.write = undefined;
    await module.flushWorkerEvents?.(5_000);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const events = async (state: string): Promise<WorkerEvent[]> => {
  // Events are written off the request thread: wait for the queue (new code only).
  await ((await import("../src/worker-events")) as Record<string, any>).flushWorkerEvents?.(5_000);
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

// Review r1 (Carson) fixes.

const MIN = 60_000;
const coldTurn = { cacheRead: 600, cacheWrite: 100_000 };
const warmTurn = { cacheRead: 50_000, cacheWrite: 1_000 };

test("r1-M2: a close after the replacement launched never explains it (long first turn)", () => {
  const t0 = 1_000_000;
  // A parks at t0. B launches at 54 min on an incompatible history, runs 2 min, and
  // finishes cold at 56 min; A only expires at 55 min, after B launched.
  const turns: UsageTurn[] = [
    { ts: t0, thread: "a", worker: "A", workerTurn: 1, ...warmTurn, costUsd: 0.1 },
    { ts: t0 + 56 * MIN, thread: "a", worker: "B", workerTurn: 1, ...coldTurn, costUsd: 2 },
  ];
  const events: WorkerEvent[] = [
    { kind: "launch", ts: t0 + 54 * MIN, worker: "B", thread: "a", session: "B", account: "x", model: "m", parallel: 0 },
    { kind: "close", ts: t0 + 55 * MIN, worker: "A", thread: "a", session: "A", account: "x", reason: "idle-expiry", idle_ms: 55 * MIN, turns: 1, age_ms: 55 * MIN },
  ];
  expect(coldRecreates(turns, events).byReason).toEqual({ unknown: { cold: 1, usd: 2 } });
});

test("r1-M1: a replay on another account is attributed to failover, whatever closed the old worker", () => {
  const t0 = 1_000_000;
  const turns: UsageTurn[] = [
    { ts: t0, thread: "f", worker: "f1", workerTurn: 1, ...warmTurn, costUsd: 0.1 },
    { ts: t0 + 2 * MIN, thread: "f", worker: "f2", workerTurn: 1, ...coldTurn, costUsd: 3 },
  ];
  const events = [
    { kind: "close", ts: t0 + MIN, worker: "f1", thread: "f", session: "f1", account: "default", reason: "process-exit", idle_ms: null, turns: 2, age_ms: MIN },
    { kind: "failover", ts: t0 + MIN + 1, worker: "f1", thread: "f", from: "default", to: "spare" },
    { kind: "launch", ts: t0 + MIN + 2, worker: "f2", thread: "f", session: "f2", account: "spare", model: "m", parallel: 0 },
  ] as WorkerEvent[];
  expect(coldRecreates(turns, events).byReason).toEqual({ failover: { cold: 1, usd: 3 } });
});

test("r1-M1: an expired-OAuth exit on stderr logs the old worker's failover to the spare account", async () => {
  await withProxy(async (state) => {
    await mkdir(join(state, "accounts/spare"), { recursive: true });
    await writeFile(join(state, "accounts/spare/.credentials.json"), "{}");
    const thread = crypto.randomUUID();
    expect((await turn(thread, "auth expire")).account).toBe("spare");
    const list = await until(() => events(state), (value) => value.some((event) => event.kind === "close"));
    const [first, second] = list.filter((event) => event.kind === "launch");
    expect(first).toMatchObject({ account: "default", thread });
    expect(second).toMatchObject({ account: "spare", thread });
    expect(list.find((event) => (event.kind as string) === "failover"))
      .toMatchObject({ worker: first!.worker, thread, from: "default", to: "spare" });
  });
});

test("r1-M3: a worker whose account credentials changed closes as auth-changed when the chat comes back", async () => {
  await withProxy(async (state, root) => {
    const thread = crypto.randomUUID();
    await turn(thread);
    // The default account switches from its login to an installed token.
    await writeFile(join(root, "base", "oauth-token"), "fake-token", { mode: 0o600 });
    const { runClaude } = await import("../src/claude");
    await runClaude({
      model: "sonnet",
      input: [{ role: "user", content: "do the thing" }, { role: "assistant", content: "done for now" }, { role: "user", content: "next" }],
      prompt_cache_key: thread,
    });
    expect((await closes(state)).map((close) => close.reason)).toEqual(["auth-changed"]);
  });
});

test("r1-M3: a prompt Claude finds too long closes its worker as prompt-too-long", async () => {
  await withProxy(async (state) => {
    const thread = crypto.randomUUID();
    expect((await turn(thread, "far too long")).text).toBe("done for now");
    expect((await closes(state)).map((close) => close.reason)).toEqual(["prompt-too-long"]);
    expect(await launches(state)).toHaveLength(2);
  });
});

test("r1-M3: a worker that never fixes its answer closes as correction-failed", async () => {
  await withProxy(async (state) => {
    const { runClaude } = await import("../src/claude");
    const tools = [{ type: "function", name: "valid", parameters: { type: "object", properties: {} } }];
    await expect(runClaude({ model: "sonnet", input: "bad tool", prompt_cache_key: crypto.randomUUID(), tools })).rejects.toThrow();
    expect((await closes(state)).map((close) => close.reason)).toEqual(["correction-failed"]);
  });
});

test("r1-M3: a compaction turn closes its worker as compacted", async () => {
  await withProxy(async (state) => {
    const { runClaude } = await import("../src/claude");
    await runClaude({
      model: "sonnet",
      input: [{ role: "user", content: "summarize" }, { type: "compaction_trigger" }],
      prompt_cache_key: crypto.randomUUID(),
    } as never);
    expect((await closes(state)).map((close) => close.reason)).toEqual(["compacted"]);
  });
});

test("r1-M3: an isolated hygiene ruling logs no launch and no close", async () => {
  await withProxy(async (state) => {
    const { runIsolatedClaude } = await import("../src/claude");
    await runIsolatedClaude({ model: "sonnet", input: "rule on this" }, new AbortController().signal);
    await Bun.sleep(100);
    expect(await events(state)).toEqual([]);
  });
});

test("r1-H1: a blocked event writer delays no launch, no timeout kill and no /health", async () => {
  await withProxy(async (state) => {
    const module = (await import("../src/worker-events")) as Record<string, any>;
    const writes: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    module.workerEventsTestHooks.write = async (_path: string, data: string) => {
      writes.push(data);
      await blocked;
    };
    const started = Date.now();
    expect((await turn(crypto.randomUUID())).text).toBe("done for now");
    process.env.CLAUDE_TIMEOUT_MS = "100";
    await expect(turn(crypto.randomUUID(), "slow turn")).rejects.toThrow(/timed out/);
    const { handleRequest } = await import("../src/app");
    expect((await handleRequest(new Request("http://127.0.0.1:3456/health"), "127.0.0.1")).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(3_000);
    // The writer took the first batch and is stuck in it; nothing reached the file.
    expect(writes.join("")).toContain('"kind":"launch"');
    expect(existsSync(join(state, "worker-events.jsonl"))).toBe(false);
    module.workerEventsTestHooks.write = undefined;
    release();
    const reasons = (await until(() => closes(state), (list) => list.length > 0)).map((close) => close.reason);
    expect(reasons).toContain("timeout");
  });
});

test("r1-H1: past the queue bound, events are dropped and counted, never blocking", async () => {
  await withProxy(async (state) => {
    process.env.WORKER_EVENTS_MAX_QUEUE = "3";
    const module = (await import("../src/worker-events")) as Record<string, any>;
    for (let i = 0; i < 10; i++)
      module.recordWorkerEvent({ kind: "launch", ts: i, worker: `w${i}`, session: "s", account: "a", model: "m", parallel: 0 });
    const list = (await events(state)) as Array<Record<string, any>>;
    const kept = list.filter((event) => event.kind === "launch").length;
    const dropped = list.filter((event) => event.kind === "dropped").reduce((sum, event) => sum + event.count, 0);
    expect(kept).toBe(3);
    expect(dropped).toBe(7);
  });
});

test("r1-Low: the file rotates past its size cap and the report reads both files", async () => {
  await withProxy(async (state) => {
    process.env.WORKER_EVENTS_MAX_BYTES = "200";
    const module = (await import("../src/worker-events")) as Record<string, any>;
    for (let i = 0; i < 4; i++) {
      module.recordWorkerEvent({ kind: "launch", ts: i, worker: `w${i}`, session: "s", account: "a", model: "m", parallel: 0 });
      await module.flushWorkerEvents(5_000);
    }
    expect(existsSync(join(state, "worker-events.jsonl.1"))).toBe(true);
    const read = module.readWorkerEvents(state, 0, 10) as WorkerEvent[];
    expect(read.map((event) => event.worker).sort()).toEqual(["w0", "w1", "w2", "w3"].slice(-read.length).sort());
    expect(read.length).toBeGreaterThanOrEqual(2);
    // The window: only events at or after `since`.
    expect((module.readWorkerEvents(state, 3, 10) as WorkerEvent[]).map((event) => event.worker)).toEqual(["w3"]);
  });
});
