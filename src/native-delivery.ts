// Opaque authority receipts name only photos its own gate prepared. The follower
// can acknowledge only members of that prepared set.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./sessions";

const lifetime = 24 * 60 * 60 * 1000;
let database: Database | undefined;
let currentPath: string | undefined;
function open() {
  const dir = stateDir();
  const path = join(dir, "native-delivery.sqlite");
  if (database && path === currentPath) return database;
  database?.close();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const db = new Database(path, { create: true });
  chmodSync(path, 0o600);
  db.exec("PRAGMA busy_timeout=2000");
  db.exec(
    "CREATE TABLE IF NOT EXISTS delivery(ticket TEXT PRIMARY KEY, hashes TEXT NOT NULL, expires INTEGER NOT NULL)",
  );
  database = db;
  currentPath = path;
  return db;
}
export function issueTicket(keys: string[]) {
  if (!keys.length) return undefined;
  const db = open(),
    ticket = randomUUID(),
    now = Date.now();
  db.query("DELETE FROM delivery WHERE expires<=?").run(now);
  db.query("INSERT INTO delivery VALUES(?,?,?)").run(ticket, JSON.stringify(keys), now + lifetime);
  return ticket;
}
export function acknowledgeTicket(
  ticket: string,
  delivered: Set<string>,
  mark: (keys: string[]) => boolean,
): boolean {
  const db = open();
  return db
    .transaction(() => {
      const row = db
        .query("SELECT hashes FROM delivery WHERE ticket=? AND expires>?")
        .get(ticket, Date.now()) as { hashes: string } | null;
      if (!row) return false;
      const keys = JSON.parse(row.hashes) as string[];
      if (keys.length) {
        if (!mark(keys.filter((key) => delivered.has(key)))) throw new Error("Delivery marker pending");
        db.query("UPDATE delivery SET hashes='[]' WHERE ticket=?").run(ticket);
      }
      return true;
    })
    .immediate();
}
