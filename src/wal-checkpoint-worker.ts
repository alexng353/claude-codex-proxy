// Checkpoints sessions.sqlite's WAL on its own thread and connection. A
// checkpoint fsyncs the WAL and the database; the HTTP thread's connection
// has auto-checkpoint off (sessions.ts) so it never pays for one.
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";

declare const self: Worker;

type Result = { busy: number; log: number; checkpointed: number };
type Message = { type: "open"; path: string; everyMs: number } | { type: "now"; id: number };

let db: Database | undefined;
let path = "";
let lastWal = "";
let timer: ReturnType<typeof setInterval> | undefined;

function checkpoint(): Result {
  if (!db) return { busy: 0, log: 0, checkpointed: 0 };
  // PASSIVE never waits for readers or writers: it copies what it can and
  // the rest goes next time.
  return db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as Result;
}

/** At most one checkpoint per interval, and only when the WAL changed. */
function tick(): void {
  try {
    const stat = statSync(`${path}-wal`);
    const wal = `${stat.mtimeMs}:${stat.size}`;
    if (wal === lastWal) return;
    checkpoint();
    lastWal = wal;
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
    }
    if (timer) clearInterval(timer);
    timer = setInterval(tick, message.everyMs);
    return;
  }
  let result: Result | { error: string };
  try {
    result = checkpoint();
  } catch (cause) {
    result = { error: (cause as Error).message };
  }
  self.postMessage({ id: message.id, result });
};
