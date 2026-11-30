import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleRequest } from "../src/app";
import {
  drainUsage,
  flushUsage,
  openUsageDb,
  recordUsage,
  resetUsageWriterForTests,
  setUsageWriteDelayForTests,
} from "../src/usage";

// proxy-sync-io-stall (Nov 30, Forge): usage writes ran on the HTTP thread, so
// a disk under I/O pressure stalled /health and every turn for 3-12 s.

let oldStateDir: string | undefined;

beforeEach(() => {
  oldStateDir = process.env.PROXY_STATE_DIR;
  process.env.PROXY_STATE_DIR = mkdtempSync(join(tmpdir(), "usage-writer-"));
});

afterEach(async () => {
  setUsageWriteDelayForTests(0);
  await flushUsage();
  // The drain test gives up on the writer; later files need a live one.
  resetUsageWriterForTests();
  process.env.PROXY_STATE_DIR = oldStateDir;
});

let turn = 0;

function record(requestId: string) {
  recordUsage(
    {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 10,
      duration_api_ms: 5,
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as never,
      modelUsage: null as never,
    },
    {
      requestId,
      workerId: "w",
      // Distinct turns: (worker, turn) is a dedupe key in usage.sqlite.
      workerTurn: ++turn,
      model: "claude-opus-5-5",
      attempt: 1,
      launchMode: "minimal",
      resumed: false,
      threadId: "thread-io",
    },
  );
}

test(
  "a usage write that blocks 2 s does not delay /health or a concurrent request",
  async () => {
    setUsageWriteDelayForTests(2000);
    const started = performance.now();
    record("slow-1");
    const [health, again] = await Promise.all([
      handleRequest(new Request("http://localhost/health")),
      handleRequest(new Request("http://localhost/health")),
    ]);
    const elapsed = performance.now() - started;
    expect(health.status).toBe(200);
    expect(again.status).toBe(200);
    expect(elapsed).toBeLessThan(500);
    // The event loop keeps turning while the write is blocked.
    const tick = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(performance.now() - tick).toBeLessThan(200);
    // And the record still lands.
    expect(await flushUsage(10_000)).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1900);
    expect(openUsageDb().query("SELECT request_id FROM turns").all()).toEqual([{ request_id: "slow-1" }]);
  },
  15_000,
);

test("records are written in order, to the state dir current when they were recorded", async () => {
  const first = process.env.PROXY_STATE_DIR!;
  record("a");
  record("b");
  process.env.PROXY_STATE_DIR = mkdtempSync(join(tmpdir(), "usage-writer-"));
  record("c");
  expect(await flushUsage()).toBe(true);
  const lines = readFileSync(join(first, "usage.jsonl"), "utf8").trim().split("\n");
  expect(lines.map((line) => JSON.parse(line).requestId)).toEqual(["a", "b"]);
  expect(openUsageDb().query("SELECT request_id FROM turns").all()).toEqual([{ request_id: "c" }]);
  expect(openUsageDb(first).query("SELECT request_id FROM turns ORDER BY id").all()).toEqual([
    { request_id: "a" },
    { request_id: "b" },
  ]);
});

test("flushUsage resolves at once when nothing is queued", async () => {
  expect(await flushUsage(1)).toBe(true);
});

// M1: the handoff drain (server.ts) calls drainUsage before process.exit. A
// writer backlog past its deadline must still land, not be dropped.
test(
  "drain writes every queued record even when the writer is stuck past the deadline",
  async () => {
    setUsageWriteDelayForTests(1000);
    record("drain-1");
    record("drain-2");
    record("drain-3");
    const started = performance.now();
    await drainUsage(200);
    // Returned only once everything was written (inline, past the deadline).
    expect(performance.now() - started).toBeGreaterThanOrEqual(200);
    expect(await flushUsage(1)).toBe(true);
    const logged = readFileSync(join(process.env.PROXY_STATE_DIR!, "usage.jsonl"), "utf8");
    for (const id of ["drain-1", "drain-2", "drain-3"]) expect(logged).toContain(id);
    expect(openUsageDb().query("SELECT request_id FROM turns ORDER BY request_id").all()).toEqual([
      { request_id: "drain-1" },
      { request_id: "drain-2" },
      { request_id: "drain-3" },
    ]);
  },
  20_000,
);
