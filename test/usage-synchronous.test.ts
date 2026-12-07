import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openUsageDb, syncUsage, writeUsageRecord, type UsageRecord } from "../src/usage";

const directory = mkdtempSync(join(tmpdir(), "usage-synchronous-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const record = (workerTurn: number): UsageRecord => ({
  timestamp: new Date(Date.UTC(2026, 11, 7, 18, workerTurn)).toISOString(),
  requestId: `req-${workerTurn}`,
  workerId: "w1",
  workerTurn,
  model: "opus",
  attempt: 1,
  launchMode: "fresh",
  resumed: false,
  isError: false,
  subtype: "success",
  usage: { input_tokens: 10, output_tokens: 5 } as UsageRecord["usage"],
  modelUsage: null,
});

// usage.jsonl is the record; usage.sqlite is an index rebuilt from it. WAL with
// synchronous = NORMAL drops the per-commit fsync (one per turn); a power loss
// can roll back the newest commits, jsonl_offset with them, and the next sync
// imports those lines again.
test("usage.sqlite runs WAL with synchronous = NORMAL", () => {
  const db = openUsageDb(directory);
  expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
  expect((db.query("PRAGMA synchronous").get() as { synchronous: number }).synchronous).toBe(1);
});

test("a commit rolled back with its jsonl_offset is imported again, once", () => {
  writeUsageRecord(directory, record(1));
  const afterFirst = statSync(join(directory, "usage.jsonl")).size;
  writeUsageRecord(directory, record(2));
  const db = openUsageDb(directory);
  const count = () => (db.query("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n;
  expect(count()).toBe(2);

  // What a power loss can leave: the second commit gone, offset back after the first line.
  db.query("DELETE FROM turns WHERE worker_turn = 2").run();
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('jsonl_offset', ?)").run(String(afterFirst));
  expect(count()).toBe(1);

  expect(syncUsage(directory)).toBe(1);
  expect(count()).toBe(2);
  // An offset rolled back past rows that survived dedupes them.
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('jsonl_offset', '0')").run();
  expect(syncUsage(directory)).toBe(0);
  expect(count()).toBe(2);
});
