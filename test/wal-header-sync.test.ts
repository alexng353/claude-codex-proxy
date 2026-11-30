import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkpointSessionsNow, recordThreadPark, sessionsDb, stateDir, threadParkSession } from "../src/sessions";

// proxy-wal-header-fsync (Nov 30, Forge): with synchronous=NORMAL, SQLite syncs
// the WAL header when a checkpointed WAL is reused, on the connection whose
// commit reuses it. That was the HTTP thread's first session write after each
// checkpoint: 0.1-1.3 s in D state (wait_log_commit) under I/O pressure.
// PRAGMA values and WAL sizes cannot show which thread syncs; strace can.

const strace = Bun.which("strace");

type Sync = { tid: number; call: string; phase: string };

function syncs(trace: string): { main: number; list: Sync[]; results: string[] } {
  let main = 0;
  let phase = "setup";
  const list: Sync[] = [];
  const results: string[] = [];
  for (const line of trace.split("\n")) {
    const marked = /^(\d+)\s+write\(2, "MARK-([a-z0-9-]+)/.exec(line);
    if (marked) {
      if (marked[2].startsWith("main-")) main = Number(marked[2].slice(5));
      else phase = marked[2];
      continue;
    }
    const result = /write\(2, "RESULT (\{.*?\})/.exec(line);
    if (result) results.push(result[1].replace(/\\"/g, '"'));
    const synced = /^(\d+)\s+(fsync|fdatasync)\(/.exec(line);
    if (synced) list.push({ tid: Number(synced[1]), call: synced[2], phase });
  }
  return { main, list, results };
}

test.skipIf(!strace)(
  "after a checkpoint, the HTTP thread's next session writes run no fsync or fdatasync",
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "wal-header-sync-"));
    const trace = join(scratch, "strace.txt");
    const run = Bun.spawnSync(
      [strace!, "-f", "-e", "trace=fsync,fdatasync,write", "-s", "200", "-o", trace,
        process.execPath, new URL("./fixtures/wal-sync-probe.ts", import.meta.url).pathname, join(scratch, "state")],
      { stdout: "pipe", stderr: "pipe", env: process.env },
    );
    expect(run.exitCode).toBe(0);
    const { main, list, results } = syncs(readFileSync(trace, "utf8"));
    expect(main).toBeGreaterThan(0);
    // Both checkpoints copied the whole WAL.
    expect(results).toHaveLength(2);
    for (const result of results) {
      const parsed = JSON.parse(result) as { busy: number; log: number; checkpointed: number; keeper?: string };
      expect(parsed.busy).toBe(0);
      expect(parsed.checkpointed).toBe(parsed.log);
    }
    // The probe sees syncs: the checkpointer ran them, on its own thread.
    const checkpointing = list.filter((sync) => sync.phase.startsWith("checkpoint-"));
    expect(checkpointing.length).toBeGreaterThan(0);
    expect(checkpointing.every((sync) => sync.tid !== main)).toBe(true);
    // The HTTP thread's session writes after each checkpoint: none.
    const onMain = list.filter((sync) => sync.tid === main && sync.phase.startsWith("write-"));
    expect(onMain).toEqual([]);
    // The WAL restart (and its header fsync) ran on the checkpointer.
    for (const result of results) expect(JSON.parse(result).keeper).toBe("written");
  },
  30_000,
);

// The keeper write holds the WAL write lock through its header fsync. An HTTP
// commit that arrives then waits in the busy handler (busy_timeout 2000) for
// that one fsync: it must wait, not throw, and its row must land.
test("an HTTP commit during the keeper's write waits for it and is not lost", async () => {
  recordThreadPark("collide-seed", "seed");
  const pending = checkpointSessionsNow({ keeperHoldMs: 800 });
  // The worker checkpoints, then holds the keeper's write lock for 800 ms.
  await Bun.sleep(150);
  const started = performance.now();
  expect(() => recordThreadPark("collide", "session-during-keeper")).not.toThrow();
  const waited = performance.now() - started;
  const result = await pending;
  expect(result.keeper).toBe("written");
  // It waited for the rest of the hold, and well under busy_timeout.
  expect(waited).toBeGreaterThan(300);
  expect(waited).toBeLessThan(1500);
  expect(threadParkSession("collide")).toBe("session-during-keeper");
}, 10_000);

test("a keeper write that cannot run never stops checkpoints or changes the HTTP connection", async () => {
  recordThreadPark("keeper-busy", "one");
  // Another writer holds the lock: the keeper (busy_timeout 0) fails at once.
  const other = new Database(join(stateDir(), "sessions.sqlite"));
  other.exec("BEGIN IMMEDIATE");
  let blocked;
  try {
    blocked = await checkpointSessionsNow();
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
  expect(blocked.busy).toBe(0);
  expect(blocked.checkpointed).toBe(blocked.log);
  expect(blocked.keeper).toBe("failed");
  // The HTTP connection is untouched and still writes; the next cycle works.
  const http = sessionsDb();
  expect(http.query("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 0 });
  expect(http.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
  recordThreadPark("keeper-busy", "two");
  expect(threadParkSession("keeper-busy")).toBe("two");
  const next = await checkpointSessionsNow();
  expect(next.busy).toBe(0);
  expect(next.keeper).toBe("written");
});
