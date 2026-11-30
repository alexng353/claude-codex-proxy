// Checkpoints sessions.sqlite's WAL on its own thread and connection. A
// checkpoint fsyncs the WAL and the database; the HTTP thread's connection
// has auto-checkpoint off (sessions.ts) so it never pays for one.
//
// After a checkpoint that copied the whole WAL, the next writer restarts the
// WAL from its start, and with synchronous=NORMAL that writer fsyncs the new
// WAL header. Left alone, that writer is the HTTP thread's next session
// commit (proxy-wal-header-fsync: 0.1-1.3 s in D state under I/O pressure).
// So this connection writes one row to `wal_keeper` (a table nothing reads)
// right after: the restart and its header fsync happen here, and the HTTP
// thread's next commit only appends. Durability is unchanged: every
// connection stays on synchronous=NORMAL.
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";

declare const self: Worker;

/** `keeper`: whether the WAL-restart write ran ("written"), was not needed ("skipped"), or failed. */
type Result = { busy: number; log: number; checkpointed: number; keeper: "written" | "skipped" | "failed" };
type Message =
  | { type: "open"; path: string; everyMs: number }
  | { type: "now"; id: number; keeperHoldMs?: number };

let db: Database | undefined;
let path = "";
let lastWal = "";
let timer: ReturnType<typeof setInterval> | undefined;

/**
 * Restart the WAL here, so its header fsync runs on this thread. Never throws:
 * a busy database (another writer holds the lock; busy_timeout is 0) or any
 * other error only means the HTTP thread may pay the header sync this cycle,
 * as before. It never touches the HTTP connection or stops checkpoints.
 * `holdMs` (tests only) keeps the write lock that long before committing.
 */
function restartWal(holdMs: number): Result["keeper"] {
  try {
    db!.exec("BEGIN IMMEDIATE");
    try {
      db!.query("INSERT OR REPLACE INTO wal_keeper (id, at) VALUES (1, ?)").run(Date.now());
      if (holdMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
      db!.exec("COMMIT");
    } catch (cause) {
      try { db!.exec("ROLLBACK"); } catch { /* not in a transaction */ }
      throw cause;
    }
    return "written";
  } catch {
    return "failed";
  }
}

function cycle(holdMs = 0): Result {
  if (!db) return { busy: 0, log: 0, checkpointed: 0, keeper: "skipped" };
  // PASSIVE never waits for readers or writers: it copies what it can and
  // the rest goes next time.
  const result = db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as Omit<Result, "keeper">;
  // Only a complete checkpoint lets the next writer restart the WAL. If a
  // reader still holds an old snapshot, SQLite appends instead of restarting,
  // and the first writer after that reader ends restarts it (and pays the
  // header sync), which may be the HTTP thread, as before this change.
  const complete = result.busy === 0 && result.log > 0 && result.checkpointed === result.log;
  return { ...result, keeper: complete ? restartWal(holdMs) : "skipped" };
}

/** At most one checkpoint per interval, and only when the WAL changed. */
function tick(): void {
  try {
    const stat = statSync(`${path}-wal`);
    const wal = `${stat.mtimeMs}:${stat.size}`;
    if (wal === lastWal) return;
    cycle();
    // After the keeper write, so that write alone does not trigger another cycle.
    const after = statSync(`${path}-wal`);
    lastWal = `${after.mtimeMs}:${after.size}`;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT")
      console.error("Sessions checkpoint failed:", (cause as Error).message);
  }
}

self.onmessage = (event: MessageEvent<Message>) => {
  const message = event.data;
  if (message.type === "open") {
    if (message.path !== path) {
      db?.close();
      path = message.path;
      lastWal = "";
      db = new Database(path);
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA synchronous = NORMAL");
    }
    if (timer) clearInterval(timer);
    timer = setInterval(tick, message.everyMs);
    return;
  }
  let result: Result | { error: string };
  try {
    result = cycle(message.keeperHoldMs ?? 0);
  } catch (cause) {
    result = { error: (cause as Error).message };
  }
  self.postMessage({ id: message.id, result });
};
