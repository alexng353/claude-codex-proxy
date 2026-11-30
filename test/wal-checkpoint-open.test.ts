import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// A failed open (SQLITE_BUSY_RECOVERY while another connection recovers the
// WAL, seen in a full-suite run on Nov 30; here, a file not there yet) must
// not end the checkpointer: sessions.ts would then checkpoint on the HTTP
// thread for the rest of the process. It retries on the next request.
test("the checkpointer survives a failed open and retries it", async () => {
  const root = mkdtempSync(join(tmpdir(), "wal-checkpoint-open-"));
  const path = join(root, "later", "sessions.sqlite");
  const worker = new Worker(new URL("../src/wal-checkpoint-worker.ts", import.meta.url).href);
  let died: unknown;
  worker.onerror = (event) => (died = event);
  const ask = (id: number) =>
    new Promise<{ result: Record<string, unknown> }>((resolve) => {
      worker.onmessage = (event) => event.data.id === id && resolve(event.data);
      worker.postMessage({ type: "now", id });
    });
  try {
    worker.postMessage({ type: "open", path, everyMs: 60_000 });
    const before = await ask(1);
    expect(died).toBeUndefined();
    expect(before.result).toHaveProperty("error");
    mkdirSync(join(root, "later"));
    const db = new Database(path, { create: true });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE wal_keeper (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)");
    db.exec("CREATE TABLE t (v TEXT)");
    db.exec("INSERT INTO t VALUES ('x')");
    const after = await ask(2);
    expect(died).toBeUndefined();
    expect(after.result).toMatchObject({ busy: 0, ran: true, keeper: "written" });
    db.close();
  } finally {
    worker.terminate();
  }
});
