/**
 * Cold worker recreates by why the chat's previous worker closed (q
 * proxy-worker-prefix-preserve). Read-only: opens usage.sqlite read-only and
 * reads worker-events.jsonl. Usage: bun run scripts/worker-cold-report.ts [--days N]
 * [--until ISO] [--state DIR]. Run once over the week after step 1 went live and once
 * over the week after step 2.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "../src/sessions";
import { coldRecreates, type UsageTurn, type WorkerEvent } from "../src/worker-events";

const arg = (name: string) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const dir = arg("--state") ?? stateDir();
const until = arg("--until") ? Date.parse(arg("--until")!) : Date.now();
const since = until - Number(arg("--days") ?? 7) * 86_400_000;

const db = new Database(join(dir, "usage.sqlite"), { readonly: true });
// An hour before the window, so the first turns in it have a previous request.
const turns = (db.query(
  `SELECT ts, thread_id AS thread, worker_id AS worker, worker_turn AS workerTurn,
     IFNULL(cache_read_tokens, 0) AS cacheRead, IFNULL(cache_write_tokens, 0) AS cacheWrite,
     IFNULL(cost_usd, 0) AS costUsd
   FROM turns WHERE ts >= ? AND ts < ? AND thread_id IS NOT NULL ORDER BY ts`,
).all(since - 3_600_000, until) as UsageTurn[]);
db.close();
const eventsPath = join(dir, "worker-events.jsonl");
const events: WorkerEvent[] = existsSync(eventsPath)
  ? readFileSync(eventsPath, "utf8").split("\n").flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as WorkerEvent] : [];
      } catch {
        return [];
      }
    })
  : [];
// Only recreates inside the window count; the hour before only supplies previous turns.
const report = coldRecreates(turns, events, 3_600_000, since);
console.log(JSON.stringify({
  since: new Date(since).toISOString(),
  until: new Date(until).toISOString(),
  events: events.length,
  ...report,
}, null, 2));
