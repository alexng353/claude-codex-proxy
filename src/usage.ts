import { Database } from "bun:sqlite";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { markThreadInFlight } from "./in-flight";
import { stateDir } from "./sessions";
import type { ClaudeResult } from "./types";

/**
 * Usage telemetry. `usage.jsonl` is the append-only raw record; `usage.sqlite`
 * is derived from it (synced by byte offset) so it can be deleted and rebuilt.
 *
 * Claude Code reports `usage` per turn but `modelUsage` (including costUSD)
 * cumulatively per process, and a `--resume` fork inherits the parent
 * session's totals. A turn's own cost is therefore the cumulative cost minus
 * the cumulative cost it started from: the same worker's previous turn, or,
 * for a worker's first turn, the row whose cumulative token totals equal this
 * row's totals minus its own usage (the fork's parent, or zero if fresh).
 * `usage` can omit some API calls inside a turn, so the previous turn of the
 * same worker is preferred over token matching whenever it exists.
 */

export type UsageMetadata = {
  requestId: string;
  workerId: string;
  workerTurn: number;
  model: string;
  effort?: string;
  attempt: number;
  launchMode: string;
  resumed: boolean;
  /** Codex's `prompt_cache_key`, which identifies the Codex thread. */
  threadId?: string;
  sessionId?: string;
  resumedFrom?: string;
  /** Proxy account ("default" or an extra account name) that answered. */
  account?: string;
};

export type UsageRecord = UsageMetadata & {
  timestamp: string;
  isError: boolean;
  subtype: string;
  usage: ClaudeResult["usage"] | null;
  modelUsage: Record<string, unknown> | null;
  durationMs?: number;
  durationApiMs?: number;
};

type Totals = {
  input: number;
  output: number;
  read: number;
  write: number;
  cost: number;
};

/**
 * Record a finished turn. The record is written by the usage writer thread:
 * the append and the SQLite commit can wait seconds on a busy disk, and on
 * the HTTP thread that wait stalled /health and every turn (Nov 30, Forge,
 * I/O pressure 52%). Await {@link flushUsage} to read the record back.
 * Accepted trade (Bubble, 2026-11-30; see sessions.ts at synchronous =
 * NORMAL): a record still queued is lost on a process crash, and
 * usage.jsonl is not fsynced. Usage is accounting, not user data.
 */
export function recordUsage(result: ClaudeResult, metadata: UsageMetadata): void {
  const record: UsageRecord = {
    timestamp: new Date().toISOString(),
    ...metadata,
    isError: result.is_error,
    subtype: result.subtype,
    usage: result.usage ?? null,
    modelUsage: result.modelUsage ?? null,
    durationMs: result.duration_ms,
    durationApiMs: result.duration_api_ms,
  };
  enqueue(stateDir(), record);
}

/**
 * Append one record to `usage.jsonl` in `directory` and import it into
 * `usage.sqlite`. Blocking; runs on the writer thread (or inline when that
 * thread is unavailable). `delayMs` simulates a slow disk in tests.
 */
export function writeUsageRecord(directory: string, record: UsageRecord, delayMs = 0): void {
  if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  let appended = false;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(jsonlPath(directory), JSON.stringify(record) + "\n", { mode: 0o600 });
    appended = true;
  } catch (error) {
    // Telemetry must not drop a completed model response. Do not log prompt content.
    console.error(
      "Unable to append Claude usage log:",
      (error as NodeJS.ErrnoException).code ?? "unknown error",
    );
  }
  try {
    if (appended) syncUsage(directory);
    else insertRecord(openUsageDb(directory), record);
  } catch (error) {
    console.error("Unable to update usage database:", (error as Error).message);
  }
}

type Queued = { directory: string; record: UsageRecord; held?: { threadId: string; path: string } };

// Records sent to the writer and not yet confirmed, by id. Kept here so a
// writer that dies can have them written inline instead of lost.
const queued = new Map<number, Queued>();
let nextId = 0;
let writer: Worker | undefined;
let writerFailed = false;
let testDelayMs = 0;
let flushWaiters: Array<() => void> = [];

/** Tests only: make every usage write block this long, wherever it runs. */
export function setUsageWriteDelayForTests(ms: number): void {
  testDelayMs = ms;
}

/**
 * Tests only: after drainUsage (or a writer failure) gave up on the writer,
 * let the next record start a fresh one. Test files share this module.
 */
export function resetUsageWriterForTests(): void {
  if (queued.size > 0) throw new Error("usage records still queued; await flushUsage() first");
  writer?.terminate();
  writer = undefined;
  writerFailed = false;
}

function settled(id: number): void {
  const item = queued.get(id);
  // A record written twice (a writer that dies mid-write) settles once.
  if (!item) return;
  queued.delete(id);
  if (item.held) release(item.held);
  if (queued.size > 0) return;
  const waiters = flushWaiters;
  flushWaiters = [];
  for (const resolve of waiters) resolve();
}

/**
 * The turn's thread stays marked in flight until its usage row commits:
 * /pins/move's idle guard reads the last turn from usage.sqlite, so a thread
 * whose row is not written yet would look idle. The mark is the shared one
 * (in-flight.sqlite), so the other handoff slot sees it too.
 */
function hold(directory: string, threadId: string | undefined): Queued["held"] {
  if (!threadId) return undefined;
  const held = { threadId, path: join(directory, "in-flight.sqlite") };
  pendingThreads.set(threadId, (pendingThreads.get(threadId) ?? 0) + 1);
  try {
    markThreadInFlight(threadId, 1, held.path);
  } catch (cause) {
    // Queued in in-flight.ts and retried; this copy's own count still covers it.
    console.error("Usage: unable to mark the thread in flight:", (cause as Error).message);
  }
  return held;
}

function release(held: NonNullable<Queued["held"]>): void {
  const left = (pendingThreads.get(held.threadId) ?? 1) - 1;
  if (left > 0) pendingThreads.set(held.threadId, left);
  else pendingThreads.delete(held.threadId);
  try {
    markThreadInFlight(held.threadId, -1, held.path);
  } catch (cause) {
    console.error("Usage: unable to clear the thread's in-flight mark:", (cause as Error).message);
  }
}

// threadId -> records of it queued in this copy and not written yet.
const pendingThreads = new Map<string, number>();

/** Threads with a usage record still being written in this copy. */
export function usagePendingThreads(): ReadonlySet<string> {
  return new Set(pendingThreads.keys());
}

function writeInline(id: number, item: Queued): void {
  try {
    writeUsageRecord(item.directory, item.record, testDelayMs);
  } finally {
    settled(id);
  }
}

function startWriter(): Worker | undefined {
  if (writer || writerFailed) return writer;
  try {
    const started = new Worker(new URL("./usage-writer.ts", import.meta.url).href);
    started.onmessage = (event: MessageEvent<{ id: number }>) => settled(event.data.id);
    started.onerror = (event) => {
      console.error("Usage writer failed; writing usage inline:", (event as ErrorEvent).message);
      writerFailed = true;
      writer = undefined;
      started.terminate();
      for (const [id, item] of [...queued]) writeInline(id, item);
    };
    // An idle writer must not keep a finished process (or a test run) alive.
    // Bun's Worker has unref(); the DOM Worker type does not declare it.
    (started as Worker & { unref(): void }).unref();
    writer = started;
  } catch (error) {
    console.error("Usage writer did not start; writing usage inline:", (error as Error).message);
    writerFailed = true;
  }
  return writer;
}

function enqueue(directory: string, record: UsageRecord): void {
  const id = nextId++;
  const item: Queued = { directory, record, held: hold(directory, record.threadId) };
  queued.set(id, item);
  const target = startWriter();
  if (!target) return writeInline(id, item);
  target.postMessage({ id, directory, record, delayMs: testDelayMs });
}

/**
 * Resolves when every record so far is written (or `timeoutMs` passed).
 * Returns whether all were written.
 */
export function flushUsage(timeoutMs = 30_000): Promise<boolean> {
  if (queued.size === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    flushWaiters.push(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * For the handoff drain, after the last request: wait up to `timeoutMs` for
 * the writer, then write whatever is still queued on this thread (nothing
 * else runs now) and return only when every record is written. A record the
 * stuck writer finishes later too is a duplicate jsonl line; usage.sqlite's
 * unique keys drop it.
 */
export async function drainUsage(timeoutMs = 30_000): Promise<void> {
  if (await flushUsage(timeoutMs)) return;
  console.log(`Usage writer still busy after ${timeoutMs} ms; writing ${queued.size} records inline`);
  writerFailed = true;
  const stuck = writer;
  writer = undefined;
  stuck?.terminate();
  for (const [id, item] of [...queued]) writeInline(id, item);
}

function jsonlPath(directory = stateDir()): string {
  return join(directory, "usage.jsonl");
}

let db: Database | undefined;
let dbPath = "";

export function openUsageDb(directory = stateDir()): Database {
  const path = join(directory, "usage.sqlite");
  if (db && dbPath === path) return db;
  db?.close();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  db = new Database(path, { create: true });
  dbPath = path;
  db.exec("PRAGMA journal_mode = WAL");
  // No fsync per commit (FULL did one per turn on the writer thread; Forge stall
  // #4, Dec 7). A power loss can roll back the newest commits and jsonl_offset
  // with them; usage.jsonl still has those lines and the next sync imports them
  // again (UNIQUE keys dedupe). Same trade as sessions.sqlite.
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 2000");
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    worker_id TEXT NOT NULL,
    worker_turn INTEGER NOT NULL,
    thread_id TEXT,
    session_id TEXT,
    resumed_from TEXT,
    model TEXT NOT NULL,
    effort TEXT,
    launch_mode TEXT,
    resumed INTEGER,
    is_error INTEGER NOT NULL,
    subtype TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    thinking_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cache_write_5m_tokens INTEGER,
    cache_write_1h_tokens INTEGER,
    web_search_requests INTEGER,
    web_fetch_requests INTEGER,
    duration_ms INTEGER,
    duration_api_ms INTEGER,
    cost_usd REAL,
    cum_input_tokens INTEGER,
    cum_output_tokens INTEGER,
    cum_cache_read_tokens INTEGER,
    cum_cache_write_tokens INTEGER,
    cum_cost_usd REAL,
    usage_json TEXT,
    model_usage_json TEXT,
    UNIQUE (worker_id, worker_turn)
  )`);
  const columns = db.query("PRAGMA table_info(turns)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "account"))
    db.exec("ALTER TABLE turns ADD COLUMN account TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS turns_ts ON turns (ts)");
  db.exec("CREATE INDEX IF NOT EXISTS turns_thread ON turns (thread_id, ts)");
  db.exec(`CREATE INDEX IF NOT EXISTS turns_cumulative
    ON turns (cum_output_tokens, cum_cache_read_tokens)`);
  // Views are recreated so an upgrade picks up their current definitions.
  const aggregates = `COUNT(*) AS turns,
      SUM(is_error) AS errors,
      SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(thinking_tokens) AS thinking_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(cache_write_tokens) AS cache_write_tokens,
      ROUND(1.0 * SUM(cache_read_tokens) / NULLIF(SUM(IFNULL(cache_read_tokens, 0) + IFNULL(cache_write_tokens, 0) + IFNULL(input_tokens, 0)), 0), 4) AS cache_hit_ratio,
      ROUND(SUM(cost_usd), 4) AS cost_usd,
      SUM(cost_usd IS NULL AND model_usage_json IS NOT NULL) AS unpriced_turns,
      SUM(duration_ms) AS duration_ms`;
  db.exec(`DROP VIEW IF EXISTS usage_daily`);
  db.exec(`CREATE VIEW usage_daily AS SELECT
      date(ts / 1000, 'unixepoch', 'localtime') AS day, model, ${aggregates}
    FROM turns GROUP BY day, model`);
  // Turns recorded before accounts existed all came from the default login.
  db.exec(`DROP VIEW IF EXISTS usage_by_account`);
  db.exec(`CREATE VIEW usage_by_account AS SELECT
      date(ts / 1000, 'unixepoch', 'localtime') AS day,
      IFNULL(account, 'default') AS account, ${aggregates}
    FROM turns GROUP BY day, IFNULL(account, 'default')`);
  db.exec(`DROP VIEW IF EXISTS usage_hourly`);
  db.exec(`DROP VIEW IF EXISTS usage_weekly`);
  // Weeks start Monday, local time: step back six days, then forward to Monday.
  db.exec(`CREATE VIEW usage_weekly AS SELECT
      date(ts / 1000, 'unixepoch', 'localtime', '-6 days', 'weekday 1') AS week_start,
      model, ${aggregates}
    FROM turns GROUP BY week_start, model`);
  db.exec(`CREATE VIEW usage_hourly AS SELECT
      strftime('%Y-%m-%d %H:00', ts / 1000, 'unixepoch', 'localtime') AS hour, model, ${aggregates}
    FROM turns GROUP BY hour, model`);
  db.exec(`DROP VIEW IF EXISTS usage_by_thread`);
  db.exec(`CREATE VIEW usage_by_thread AS SELECT
      thread_id,
      datetime(MIN(ts) / 1000, 'unixepoch', 'localtime') AS first_turn,
      datetime(MAX(ts) / 1000, 'unixepoch', 'localtime') AS last_turn,
      COUNT(DISTINCT worker_id) AS workers, ${aggregates}
    FROM turns WHERE thread_id IS NOT NULL GROUP BY thread_id`);
  return db;
}

/** Import JSONL rows appended since the last sync. Safe to call repeatedly. */
export function syncUsage(directory = stateDir()): number {
  const database = openUsageDb(directory);
  const path = jsonlPath(directory);
  if (!existsSync(path)) return 0;
  const row = database
    .query("SELECT value FROM meta WHERE key = 'jsonl_offset'")
    .get() as { value: string } | null;
  let offset = Number(row?.value ?? 0);
  const fd = openSync(path, "r");
  let imported = 0;
  try {
    const size = fstatSync(fd).size;
    // A truncated or replaced log restarts from zero; UNIQUE keys dedupe.
    if (size < offset) offset = 0;
    if (size === offset) return 0;
    const buffer = Buffer.alloc(size - offset);
    readSync(fd, buffer, 0, buffer.length, offset);
    // Only whole lines; a concurrent append may still be writing the last one.
    const end = buffer.lastIndexOf(0x0a);
    if (end < 0) return 0;
    const text = buffer.subarray(0, end).toString("utf8");
    database.transaction(() => {
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let record: UsageRecord;
        try {
          record = JSON.parse(line) as UsageRecord;
        } catch {
          continue;
        }
        if (insertRecord(database, record)) imported++;
      }
      database
        .query("INSERT OR REPLACE INTO meta (key, value) VALUES ('jsonl_offset', ?)")
        .run(String(offset + end + 1));
    })();
  } finally {
    closeSync(fd);
  }
  return imported;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optional(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function cumulativeTotals(
  modelUsage: Record<string, unknown> | null | undefined,
): Totals | undefined {
  if (!modelUsage || Object.keys(modelUsage).length === 0) return undefined;
  const totals: Totals = { input: 0, output: 0, read: 0, write: 0, cost: 0 };
  for (const value of Object.values(modelUsage)) {
    const entry = (value ?? {}) as Record<string, unknown>;
    totals.input += num(entry.inputTokens);
    totals.output += num(entry.outputTokens);
    totals.read += num(entry.cacheReadInputTokens);
    totals.write += num(entry.cacheCreationInputTokens);
    totals.cost += num(entry.costUSD);
  }
  return totals;
}

/** This turn's own cost, or null when the process's starting totals are unknown. */
function turnCost(
  database: Database,
  record: UsageRecord,
  cumulative: Totals | undefined,
): number | null {
  const usage = record.usage;
  if (!cumulative) {
    // Failed turns report empty modelUsage; with no tokens they cost nothing.
    const tokens = usage
      ? num(usage.input_tokens) +
        num(usage.output_tokens) +
        num(usage.cache_read_input_tokens) +
        num(usage.cache_creation_input_tokens)
      : NaN;
    return tokens === 0 ? 0 : null;
  }
  const prior = database
    .query(
      `SELECT cum_cost_usd FROM turns
       WHERE worker_id = ? AND worker_turn < ? AND cum_cost_usd IS NOT NULL
       ORDER BY worker_turn DESC LIMIT 1`,
    )
    .get(record.workerId, record.workerTurn) as { cum_cost_usd: number } | null;
  if (prior) return round(cumulative.cost - prior.cum_cost_usd);
  if (!usage) return null;
  const base = {
    input: cumulative.input - num(usage.input_tokens),
    output: cumulative.output - num(usage.output_tokens),
    read: cumulative.read - num(usage.cache_read_input_tokens),
    write: cumulative.write - num(usage.cache_creation_input_tokens),
  };
  if (!base.input && !base.output && !base.read && !base.write)
    return round(cumulative.cost);
  const previous = database
    .query(
      `SELECT cum_cost_usd FROM turns
       WHERE cum_output_tokens = ? AND cum_cache_read_tokens = ?
         AND cum_input_tokens = ? AND cum_cache_write_tokens = ?
         AND model = ? AND (? IS NULL OR session_id = ?)
       ORDER BY ts DESC LIMIT 2`,
    )
    .all(base.output, base.read, base.input, base.write, record.model,
      record.resumedFrom ?? null, record.resumedFrom ?? null) as
    Array<{ cum_cost_usd: number | null }>;
  if (previous.length !== 1 || previous[0].cum_cost_usd == null) return null;
  const cost = cumulative.cost - previous[0].cum_cost_usd;
  return cost >= 0 ? round(cost) : null;
}

function round(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

function insertRecord(database: Database, record: UsageRecord): boolean {
  const usage = (record.usage ?? {}) as Record<string, any>;
  const cumulative = cumulativeTotals(record.modelUsage);
  const ts = Date.parse(record.timestamp);
  const result = database
    .query(
      `INSERT OR IGNORE INTO turns (
        ts, request_id, attempt, worker_id, worker_turn, thread_id, session_id,
        resumed_from, model, effort, launch_mode, resumed, is_error, subtype,
        input_tokens, output_tokens, thinking_tokens, cache_read_tokens,
        cache_write_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
        web_search_requests, web_fetch_requests, duration_ms, duration_api_ms,
        cost_usd, cum_input_tokens, cum_output_tokens, cum_cache_read_tokens,
        cum_cache_write_tokens, cum_cost_usd, usage_json, model_usage_json,
        account
      ) VALUES (${Array(34).fill("?").join(", ")})`,
    )
    .run(
      Number.isFinite(ts) ? ts : Date.now(),
      record.requestId ?? "",
      record.attempt ?? 1,
      record.workerId ?? "",
      record.workerTurn ?? 0,
      record.threadId ?? null,
      record.sessionId ?? null,
      record.resumedFrom ?? null,
      record.model ?? "",
      record.effort ?? null,
      record.launchMode ?? null,
      record.resumed === undefined ? null : Number(record.resumed),
      Number(Boolean(record.isError)),
      record.subtype ?? null,
      optional(usage.input_tokens),
      optional(usage.output_tokens),
      optional(usage.output_tokens_details?.thinking_tokens),
      optional(usage.cache_read_input_tokens),
      optional(usage.cache_creation_input_tokens),
      optional(usage.cache_creation?.ephemeral_5m_input_tokens),
      optional(usage.cache_creation?.ephemeral_1h_input_tokens),
      optional(usage.server_tool_use?.web_search_requests),
      optional(usage.server_tool_use?.web_fetch_requests),
      optional(record.durationMs),
      optional(record.durationApiMs),
      turnCost(database, record, cumulative),
      cumulative?.input ?? null,
      cumulative?.output ?? null,
      cumulative?.read ?? null,
      cumulative?.write ?? null,
      cumulative ? round(cumulative.cost) : null,
      record.usage ? JSON.stringify(record.usage) : null,
      record.modelUsage ? JSON.stringify(record.modelUsage) : null,
      record.account ?? null,
    );
  return result.changes > 0;
}
