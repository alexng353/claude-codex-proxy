import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkpointSessionsNow,
  claimThreadAccount,
  pinThreadAccount,
  recordThreadPark,
  saveSession,
  sessionsDb,
  setCheckpointIntervalForTests,
  setThreadAgentName,
  threadAgentName,
  stateDir,
  threadAccount,
  threadParkSession,
} from "../src/sessions";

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
/**
 * Run `write` on this (HTTP) thread while the checkpointer holds the keeper's
 * write lock for `holdMs`. The worker says when it holds the lock, so no sleep
 * guesses how long it takes to get there.
 */
async function duringKeeperHold(holdMs: number, write: () => void, tick = false) {
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  const pending = checkpointSessionsNow({ keeperHoldMs: holdMs, onHeld: held, tick });
  // A cycle that never takes the keeper's lock answers instead; its result
  // (keeper not "written") fails the caller's assertion at once.
  await Promise.race([holding, pending]);
  const started = performance.now();
  let error: unknown;
  try {
    write();
  } catch (caught) {
    error = caught;
  }
  return { error, waited: performance.now() - started, result: await pending };
}

// r1 M1: under I/O pressure the keeper's header fsync can outlast the old 2 s
// busy_timeout. A colliding session or pin write must wait, not throw.
test("a session write during a 3 s keeper hold waits, does not throw, and lands", async () => {
  recordThreadPark("collide-seed", "seed");
  const { error, waited, result } = await duringKeeperHold(3000, () =>
    recordThreadPark("collide", "session-during-keeper"),
  );
  expect(result.keeper).toBe("written");
  expect(error).toBeUndefined();
  // It waited out the hold: longer than the old busy_timeout.
  expect(waited).toBeGreaterThan(2000);
  expect(threadParkSession("collide")).toBe("session-during-keeper");
}, 15_000);

test("a pin write during a 3 s keeper hold waits, does not throw, and lands", async () => {
  recordThreadPark("collide-pin-seed", "seed");
  const { error, waited, result } = await duringKeeperHold(3000, () => pinThreadAccount("collide-pin", "spare"));
  expect(result.keeper).toBe("written");
  expect(error).toBeUndefined();
  expect(waited).toBeGreaterThan(2000);
  expect(threadAccount("collide-pin")).toBe("spare");
}, 15_000);

// r2 M1: a DEFERRED transaction that reads, then writes, gets SQLITE_BUSY on
// the lock upgrade without consulting the busy handler. Agent names (read the
// previous one, then write) must take the write lock up front and wait.
test("an agent-name write during a 3 s keeper hold waits, does not throw, and lands", async () => {
  recordThreadPark("collide-name-seed", "seed");
  setThreadAgentName("collide-name", "Before");
  let previous: string | undefined;
  const { error, waited, result } = await duringKeeperHold(3000, () => {
    previous = setThreadAgentName("collide-name", "During");
  });
  expect(result.keeper).toBe("written");
  expect(error).toBeUndefined();
  expect(waited).toBeGreaterThan(2000);
  expect(previous).toBe("Before");
  expect(threadAgentName("collide-name")).toBe("During");
}, 15_000);

// A new chat's first turn: its account claim (claude.ts runClaudeTurn, uncaught)
// and its session save must survive a slow keeper, not fail the turn.
test("a new chat's account claim and session save during a 3 s keeper hold wait and land", async () => {
  recordThreadPark("new-chat-seed", "seed");
  const claim = await duringKeeperHold(3000, () => claimThreadAccount("new-chat", "spare"));
  expect(claim.result.keeper).toBe("written");
  expect(claim.error).toBeUndefined();
  expect(claim.waited).toBeGreaterThan(2000);
  expect(threadAccount("new-chat")).toBe("spare");

  recordThreadPark("new-chat-seed", "seed-2");
  const sessionId = crypto.randomUUID();
  const save = await duringKeeperHold(3000, () =>
    saveSession({
      sessionId,
      model: "claude-opus-5-5",
      effort: "high",
      instructionsHash: "i",
      toolsHash: "t",
      seenCount: 1,
      prefixHash: "p",
      lastText: "",
      lastCallIds: [],
    }),
  );
  expect(save.result.keeper).toBe("written");
  expect(save.error).toBeUndefined();
  expect(save.waited).toBeGreaterThan(2000);
  expect(sessionsDb().query("SELECT session_id FROM sessions WHERE session_id = ?").get(sessionId)).toEqual({
    session_id: sessionId,
  });
}, 20_000);

// r1 L1: the timer cycles only when another connection committed since the
// last cycle (PRAGMA data_version, read before the cycle). A commit that lands
// while the keeper runs must still get its own cycle.
test("the timer skips an idle WAL and catches a commit made during the keeper", async () => {
  // The real 10 s timer shares the worker's data_version state: an hour keeps
  // it from running between these ticks (r2 L3).
  setCheckpointIntervalForTests(3_600_000);
  try {
    recordThreadPark("version-seed", "seed");
    expect((await checkpointSessionsNow({ tick: true })).ran).toBe(true);
    expect((await checkpointSessionsNow({ tick: true })).ran).toBe(false);
    recordThreadPark("version", "one");
    const during = await duringKeeperHold(300, () => recordThreadPark("version", "during-keeper"), true);
    expect(during.result.ran).toBe(true);
    expect(during.error).toBeUndefined();
    // That commit came after this cycle's version read: the next tick runs and copies it.
    const next = await checkpointSessionsNow({ tick: true });
    expect(next.ran).toBe(true);
    expect(next.busy).toBe(0);
    expect(next.checkpointed).toBe(next.log);
    expect((await checkpointSessionsNow({ tick: true })).ran).toBe(false);
  } finally {
    setCheckpointIntervalForTests();
  }
}, 15_000);

// The override must reach the worker's timer, or the test above still races it.
test("the checkpointer's timer interval can be set for tests", async () => {
  setCheckpointIntervalForTests(50);
  try {
    recordThreadPark("interval", "one");
    // The 50 ms timer runs the cycle for this commit; the default 10 s one would not have yet.
    await Bun.sleep(500);
    expect((await checkpointSessionsNow({ tick: true })).ran).toBe(false);
  } finally {
    setCheckpointIntervalForTests();
  }
});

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
