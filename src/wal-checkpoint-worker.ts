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
// connection stays on synchronous=NORMAL. An HTTP commit that collides with
// the keeper waits for it (sessions.ts HTTP_BUSY_TIMEOUT_MS), never fails.
import { Database } from "bun:sqlite";

declare const self: Worker;

/**
 * `keeper`: whether the WAL-restart write ran ("written"), was not needed
 * ("skipped"), or failed. `ran`: false when a timer tick found no commit by
 * another connection since the last cycle and did nothing.
 */
type Result = { busy: number; log: number; checkpointed: number; keeper: "written" | "skipped" | "failed"; ran: boolean };
type Message =
  | { type: "open"; path: string; everyMs: number }
  | { type: "now"; id: number; keeperHoldMs?: number; tick?: boolean };

let db: Database | undefined;
let path = "";
// PRAGMA data_version at the start of the last cycle. It changes only when
// another connection commits, never for this connection's own keeper write,
// and it is read before the cycle, so a commit at any moment after that read
// (even during the keeper) makes the next tick run.
let lastVersion: number | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let reportedOpenFailure = false;

/**
 * Open this worker's connection to `path` if it is not open yet. A failure
 * (SQLITE_BUSY_RECOVERY while another connection recovers the WAL, a file
 * not there yet) is retried on the next tick or request. It must not throw:
 * an uncaught error ends the worker, and sessions.ts then checkpoints on the
 * HTTP thread again for the rest of the process.
 */
function connect(): boolean {
  if (db) return true;
  if (!path) return false;
  let opened: Database | undefined;
  try {
    opened = new Database(path);
    opened.exec("PRAGMA busy_timeout = 0");
    opened.exec("PRAGMA synchronous = NORMAL");
    db = opened;
    reportedOpenFailure = false;
    return true;
  } catch (cause) {
    try { opened?.close(); } catch { /* never opened */ }
    if (!reportedOpenFailure) console.error("Sessions checkpointer: open failed, retrying:", (cause as Error).message);
    reportedOpenFailure = true;
    return false;
  }
}

/**
 * Restart the WAL here, so its header fsync runs on this thread. Never throws:
 * a busy database (another writer holds the lock; busy_timeout is 0) or any
 * other error only means the HTTP thread may pay the header sync this cycle,
 * as before. It never touches the HTTP connection or stops checkpoints.
 * Tests only: `holdMs` keeps the write lock that long before committing, and
 * `id` gets a { held } message once the lock is held.
 */
function restartWal(holdMs: number, id?: number): Result["keeper"] {
  try {
    db!.exec("BEGIN IMMEDIATE");
    try {
      db!.query("INSERT OR REPLACE INTO wal_keeper (id, at) VALUES (1, ?)").run(Date.now());
      if (holdMs > 0) {
        if (id !== undefined) self.postMessage({ id, held: true });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
      }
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

function cycle(holdMs = 0, id?: number): Result {
  if (!db) return { busy: 0, log: 0, checkpointed: 0, keeper: "skipped", ran: false };
  // PASSIVE never waits for readers or writers: it copies what it can and
  // the rest goes next time.
  const result = db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as Omit<Result, "keeper" | "ran">;
  // Only a complete checkpoint lets the next writer restart the WAL. If a
  // reader still holds an old snapshot, SQLite appends instead of restarting,
  // and the first writer after that reader ends restarts it (and pays the
  // header sync), which may be the HTTP thread, as before this change.
  const complete = result.busy === 0 && result.log > 0 && result.checkpointed === result.log;
  return { ...result, keeper: complete ? restartWal(holdMs, id) : "skipped", ran: true };
}

/** The timer's path: a cycle only when another connection committed since the last one. */
function tick(holdMs = 0, id?: number): Result {
  const version = (db!.query("PRAGMA data_version").get() as { data_version: number }).data_version;
  if (version === lastVersion) return { busy: 0, log: 0, checkpointed: 0, keeper: "skipped", ran: false };
  lastVersion = version;
  return cycle(holdMs, id);
}

function onTimer(): void {
  try {
    if (connect()) tick();
  } catch (cause) {
    console.error("Sessions checkpoint failed:", (cause as Error).message);
  }
}

self.onmessage = (event: MessageEvent<Message>) => {
  const message = event.data;
  if (message.type === "open") {
    if (message.path !== path) {
      db?.close();
      db = undefined;
      path = message.path;
      lastVersion = undefined;
      connect();
    }
    if (timer) clearInterval(timer);
    timer = setInterval(onTimer, message.everyMs);
    return;
  }
  let result: Result | { error: string };
  try {
    if (!connect()) throw new Error("sessions database not open yet");
    const hold = message.keeperHoldMs ?? 0;
    result = message.tick ? tick(hold, message.id) : cycle(hold, message.id);
  } catch (cause) {
    result = { error: (cause as Error).message };
  }
  self.postMessage({ id: message.id, result });
};
