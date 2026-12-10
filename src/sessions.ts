import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, type Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Maps Codex conversation prefixes to persisted Claude Code sessions, so a
 * conversation whose Claude process is gone (idle expiry, crash, proxy
 * restart) can continue with `claude --resume`. Resuming replays the exact
 * message history, which keeps Anthropic's prompt cache hitting; re-sending
 * the conversation as one flattened message does not.
 */
export type SessionKey = {
  model: string;
  effort: string;
  instructionsHash: string;
  toolsHash: string;
};

export type StoredSession = SessionKey & {
  sessionId: string;
  seenCount: number;
  prefixHash: string;
  lastText: string;
  lastCallIds: string[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function stateDir(): string {
  return (
    process.env.PROXY_STATE_DIR ??
    join(
      process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"),
      "claude-codex-proxy",
    )
  );
}

let db: Database | undefined;
let dbPath = "";

/** How often the checkpointer looks at the WAL (it skips an unchanged one). */
const CHECKPOINT_EVERY_MS = 10_000;
/**
 * How long a write on this (HTTP-thread) connection waits for another
 * writer's lock before SQLITE_BUSY. Every sessions.sqlite writer holds the
 * lock for one synchronous commit only (bun:sqlite transactions cannot span
 * an await): the checkpointer's WAL-restart write (its header fsync), the
 * other handoff slot's commits, a pin edit with its backup file. So a wait
 * ends when that commit's I/O ends; this cap only decides whether a commit
 * slower than it costs a stall or a lost session/pin write. 2 s lost writes
 * under the I/O pressure the checkpointer exists for (proxy-wal-header-fsync
 * r1); 30 s is above every stall seen on Forge (15 s) and well under a turn.
 *
 * The busy handler only covers taking the write lock up front. A DEFERRED
 * transaction that reads and then writes gets SQLITE_BUSY on the upgrade at
 * once, without waiting. So every multi-statement transaction on this
 * connection must be IMMEDIATE (`.immediate()`): setThreadAgentName and
 * writeThreadAccounts are; single statements take the lock up front anyway.
 */
const HTTP_BUSY_TIMEOUT_MS = 30_000;
// How often the checkpointer's timer runs; tests can stretch it so the timer
// never races their own ticks (setCheckpointIntervalForTests).
let checkpointEveryMs = CHECKPOINT_EVERY_MS;
let checkpointer: Worker | undefined;
let checkpointerFailed = false;
let checkpointId = 0;
const checkpointWaiters = new Map<number, (result: CheckpointResult) => void>();
const heldWaiters = new Map<number, () => void>();
type CheckpointResult = { busy: number; log: number; checkpointed: number; keeper?: "written" | "skipped" | "failed"; ran?: boolean };

/** Point the checkpointer at `path`, starting it once. False if it cannot run. */
function startCheckpointer(path: string): boolean {
  if (checkpointerFailed) return false;
  try {
    if (!checkpointer) {
      const started = new Worker(new URL("./wal-checkpoint-worker.ts", import.meta.url).href);
      started.onmessage = (event: MessageEvent<{ id: number; held?: true; result?: CheckpointResult | { error: string } }>) => {
        if (event.data.held) {
          heldWaiters.get(event.data.id)?.();
          heldWaiters.delete(event.data.id);
          return;
        }
        const resolve = checkpointWaiters.get(event.data.id);
        checkpointWaiters.delete(event.data.id);
        if (!resolve) return;
        const result = event.data.result!;
        if ("error" in result) resolve({ busy: 1, log: -1, checkpointed: -1 });
        else resolve(result);
      };
      started.onerror = (event) => {
        console.error("Sessions checkpointer failed; checkpointing on commit again:", (event as ErrorEvent).message);
        checkpointerFailed = true;
        checkpointer = undefined;
        started.terminate();
        try { db?.exec("PRAGMA wal_autocheckpoint = 1000"); } catch { /* the next open sets it */ }
        for (const resolve of checkpointWaiters.values()) resolve({ busy: 1, log: -1, checkpointed: -1 });
        checkpointWaiters.clear();
      };
      // Bun's Worker has unref(); the DOM Worker type does not declare it.
      (started as Worker & { unref(): void }).unref();
      checkpointer = started;
    }
    checkpointer.postMessage({ type: "open", path, everyMs: checkpointEveryMs });
    return true;
  } catch (cause) {
    console.error("Sessions checkpointer did not start; checkpointing on commit:", (cause as Error).message);
    checkpointerFailed = true;
    return false;
  }
}

/**
 * Checkpoint sessions.sqlite on the checkpointer now (tests and diagnostics).
 * Tests only: `keeperHoldMs` holds the WAL-restart write's lock that long,
 * and `onHeld` runs once the worker holds it. `tick` runs the timer's path
 * instead (skipped when no other connection committed since the last cycle).
 */
export function checkpointSessionsNow(
  options: { keeperHoldMs?: number; onHeld?: () => void; tick?: boolean } = {},
): Promise<CheckpointResult> {
  open();
  const target = checkpointer;
  if (!target) return Promise.resolve({ busy: 1, log: -1, checkpointed: -1 });
  const id = checkpointId++;
  return new Promise((resolve) => {
    checkpointWaiters.set(id, resolve);
    if (options.onHeld) heldWaiters.set(id, options.onHeld);
    target.postMessage({ type: "now", id, keeperHoldMs: options.keeperHoldMs ?? 0, tick: options.tick ?? false });
  });
}

/**
 * Tests only: run the checkpointer's timer every `ms` (default
 * CHECKPOINT_EVERY_MS when omitted). The timer shares the worker's
 * data_version state with `tick` requests, so a test of that state stretches
 * it out of the way. Messages to the worker run in order, so this takes
 * effect before any request sent after it.
 */
export function setCheckpointIntervalForTests(ms?: number): void {
  checkpointEveryMs = ms ?? CHECKPOINT_EVERY_MS;
  open();
  checkpointer?.postMessage({ type: "open", path: dbPath, everyMs: checkpointEveryMs });
}

/** The sessions database connection (diagnostics and tests). */
export function sessionsDb(): Database {
  return open();
}

function open(): Database {
  const directory = stateDir();
  const path = join(directory, "sessions.sqlite");
  if (db && dbPath === path) return db;
  db?.close();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  db = new Database(path, { create: true });
  dbPath = path;
  db.exec("PRAGMA journal_mode = WAL");
  // No fsync per commit: these commits run on the HTTP thread, several per
  // turn, and each fsync waited seconds under I/O pressure (proxy-sync-io-stall).
  // In WAL mode NORMAL stays consistent after a process crash; an OS crash
  // or power loss can drop the last commits (a resume or a pin change).
  // ACCEPTED TRADE (Bubble, 2026-11-30 14:05 MST; no durable-ack or
  // group-commit item): sessions on NORMAL may lose their last acknowledged
  // commits on an OS crash or power loss; usage rows still in the writer
  // queue (usage.ts) may be lost on a process crash; usage.jsonl is not
  // fsynced. Reasons: Forge rarely loses power; a lost session mapping is
  // recoverable (resume, repin, claude-account-move); usage is accounting,
  // not user data. The database itself is never corrupted (WAL + NORMAL).
  db.exec("PRAGMA synchronous = NORMAL");
  // A checkpoint fsyncs the WAL and the database, and auto-checkpoint runs it
  // on the committing connection: this one, on the HTTP thread. A worker
  // checkpoints instead (wal-checkpoint-worker.ts); if it cannot start, the
  // default comes back so the WAL cannot grow without bound.
  db.exec("PRAGMA wal_autocheckpoint = 0");
  if (!startCheckpointer(path)) db.exec("PRAGMA wal_autocheckpoint = 1000");
  db.exec(`PRAGMA busy_timeout = ${HTTP_BUSY_TIMEOUT_MS}`);
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    effort TEXT NOT NULL,
    instructions_hash TEXT NOT NULL,
    tools_hash TEXT NOT NULL,
    seen_count INTEGER NOT NULL DEFAULT 0,
    prefix_hash TEXT NOT NULL DEFAULT '',
    last_text TEXT NOT NULL DEFAULT '',
    last_call_ids TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS sessions_lookup
    ON sessions (model, effort, instructions_hash, tools_hash, updated_at)`);
  db.exec(`CREATE TABLE IF NOT EXISTS thread_accounts (
    thread_id TEXT PRIMARY KEY,
    account TEXT NOT NULL
  )`);
  // Kept apart from thread_accounts so a clear keeps the count, and so slots
  // still running older code (they read only thread_accounts) are unaffected.
  db.exec(`CREATE TABLE IF NOT EXISTS thread_account_generations (
    thread_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL
  )`);
  // A chat's own agent name (agent-identity.ts). No row: the default identity.
  db.exec(`CREATE TABLE IF NOT EXISTS thread_agent_names (
    thread_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  // The Claude session that last parked each chat, on any proxy copy (both share this
  // file): a composer-prediction fork runs only from the session that holds the chat's
  // latest turn, never from an older one another copy has since moved past.
  db.exec(`CREATE TABLE IF NOT EXISTS thread_parks (
    thread_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    parked_at INTEGER NOT NULL
  )`);
  // Written only by the checkpointer, to restart the WAL on its own thread
  // (wal-checkpoint-worker.ts); nothing reads it.
  db.exec("CREATE TABLE IF NOT EXISTS wal_keeper (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)");
  return db;
}

/** A worker of this chat parked (a final answer or tool calls): it holds the latest turn. */
export function recordThreadPark(threadId: string, sessionId: string): void {
  open()
    .query(`INSERT INTO thread_parks (thread_id, session_id, parked_at) VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET session_id = excluded.session_id, parked_at = excluded.parked_at`)
    .run(threadId, sessionId, Date.now());
}

/** The session that last parked `threadId` on any proxy copy, if any. */
export function threadParkSession(threadId: string): string | undefined {
  const row = open().query("SELECT session_id FROM thread_parks WHERE thread_id = ?")
    .get(threadId) as { session_id: string } | null;
  return row?.session_id;
}

export function threadAgentName(threadId: string): string | undefined {
  const row = open().query("SELECT name FROM thread_agent_names WHERE thread_id = ?")
    .get(threadId) as { name: string } | null;
  return row?.name;
}

/** Set or (with undefined) clear a chat's agent name; returns the one it replaced. */
export function setThreadAgentName(threadId: string, name: string | undefined): string | undefined {
  const database = open();
  // IMMEDIATE: it reads, then writes; see HTTP_BUSY_TIMEOUT_MS.
  return database.transaction(() => {
    const previous = threadAgentName(threadId);
    if (name === undefined)
      database.query("DELETE FROM thread_agent_names WHERE thread_id = ?").run(threadId);
    else
      database.query(`INSERT INTO thread_agent_names (thread_id, name, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`)
        .run(threadId, name, Date.now());
    return previous;
  }).immediate();
}

export function listThreadAgentNames(): Array<{ threadId: string; name: string; updatedAt: string }> {
  return (open().query("SELECT thread_id, name, updated_at FROM thread_agent_names ORDER BY thread_id")
    .all() as Array<{ thread_id: string; name: string; updated_at: number }>)
    .map((row) => ({ threadId: row.thread_id, name: row.name, updatedAt: new Date(row.updated_at).toISOString() }));
}

/** Account ownership outlives transcript pruning and quota resets. */
export function threadAccount(threadId: string): string | undefined {
  const row = open().query("SELECT account FROM thread_accounts WHERE thread_id = ?")
    .get(threadId) as { account: string } | null;
  return row?.account;
}

/** Concurrent first requests must use the assignment already recorded. */
export function claimThreadAccount(threadId: string, account: string): string {
  open().query("INSERT OR IGNORE INTO thread_accounts (thread_id, account) VALUES (?, ?)")
    .run(threadId, account);
  return threadAccount(threadId)!;
}

/**
 * A pin and its generation. The generation counts explicit edits (the pin API)
 * and survives a clear, so a finishing turn can tell "still the pin I read"
 * from "edited away and back again" (A -> C -> A).
 */
export type ThreadPin = { account: string; generation: number };

export function threadPin(threadId: string): ThreadPin | undefined {
  const row = open().query(`SELECT a.account, COALESCE(g.generation, 0) AS generation
      FROM thread_accounts a LEFT JOIN thread_account_generations g ON g.thread_id = a.thread_id
      WHERE a.thread_id = ?`).get(threadId) as ThreadPin | null;
  return row ?? undefined;
}

/**
 * Save the account a turn ran on. With `expected` the save is a compare-and-set:
 * it applies only while the pin still names the account the turn read at its
 * start and, given `generation`, no explicit edit happened since. A pin moved
 * through the API mid-turn therefore stays as the API left it.
 */
export function pinThreadAccount(
  threadId: string,
  account: string,
  expected?: string,
  generation?: number,
): void {
  if (expected !== undefined) {
    open().query(`UPDATE thread_accounts SET account = ?1
      WHERE thread_id = ?2 AND account = ?3 AND (?4 IS NULL OR
        COALESCE((SELECT generation FROM thread_account_generations WHERE thread_id = ?2), 0) = ?4)`)
      .run(account, threadId, expected, generation ?? null);
    return;
  }
  open().query(`INSERT INTO thread_accounts (thread_id, account) VALUES (?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET account = excluded.account`).run(threadId, account);
}

export function listThreadAccounts(): Array<{ threadId: string; account: string }> {
  return (open().query("SELECT thread_id, account FROM thread_accounts ORDER BY account, thread_id")
    .all() as Array<{ thread_id: string; account: string }>)
    .map((row) => ({ threadId: row.thread_id, account: row.account }));
}

/** One pin edit: a new account, or null to clear the pin. */
export type PinWrite = { threadId: string; account: string | null };
export type PinChange = { threadId: string; from: string | null; to: string | null };
export type PinSnapshot = {
  threadAccounts: Array<{ threadId: string; account: string }>;
  generations: Array<{ threadId: string; generation: number }>;
};

/** Current pins and durable edit history, including generations retained after clear. */
export function threadAccountSnapshot(): PinSnapshot {
  return {
    threadAccounts: listThreadAccounts(),
    generations: (open().query("SELECT thread_id, generation FROM thread_account_generations ORDER BY thread_id")
      .all() as Array<{ thread_id: string; generation: number }>)
      .map((row) => ({ threadId: row.thread_id, generation: row.generation })),
  };
}

/**
 * Apply pin edits in one IMMEDIATE transaction. `plan` runs inside it, so a
 * bulk move selects from the same snapshot it writes. When anything changes,
 * `backup` receives the pre-edit pins first, inside the transaction, and must
 * return where it saved them; a throw from it or from any write rolls back
 * every edit. Each edit bumps the thread's generation.
 */
export function writeThreadAccounts(
  plan: (current: ReadonlyMap<string, string>, history: ReadonlySet<string>) => PinWrite[],
  backup: (snapshot: PinSnapshot) => string,
): { changes: PinChange[]; backup: string | null } {
  const database = open();
  const run = database.transaction(() => {
    const snapshot = threadAccountSnapshot();
    const current = new Map(snapshot.threadAccounts.map((row) => [row.threadId, row.account]));
    const history = new Set(snapshot.generations.map((row) => row.threadId));
    const working = new Map(current);
    const changes: PinChange[] = [];
    for (const write of plan(current, history)) {
      const from = working.get(write.threadId) ?? null;
      if (from === write.account) continue;
      if (write.account === null) working.delete(write.threadId);
      else working.set(write.threadId, write.account);
      changes.push({ threadId: write.threadId, from, to: write.account });
    }
    if (!changes.length) return { changes, backup: null };
    const saved = backup(snapshot);
    const upsert = database.query(`INSERT INTO thread_accounts (thread_id, account) VALUES (?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET account = excluded.account`);
    const remove = database.query("DELETE FROM thread_accounts WHERE thread_id = ?");
    const bump = database.query(`INSERT INTO thread_account_generations (thread_id, generation) VALUES (?, 1)
      ON CONFLICT(thread_id) DO UPDATE SET generation = generation + 1`);
    for (const change of changes) {
      if (change.to === null) remove.run(change.threadId);
      else upsert.run(change.threadId, change.to);
      bump.run(change.threadId);
    }
    return { changes, backup: saved };
  });
  return run.immediate();
}

/** Record a session as soon as its process starts, so pruning can delete its
 * transcript even if the process never completes a turn. */
export function registerSession(sessionId: string, key: SessionKey): void {
  const now = Date.now();
  open()
    .query(
      `INSERT OR IGNORE INTO sessions
        (session_id, model, effort, instructions_hash, tools_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionId, key.model, key.effort, key.instructionsHash, key.toolsHash, now, now);
}

export function saveSession(session: StoredSession): void {
  const now = Date.now();
  open()
    .query(
      `INSERT INTO sessions
        (session_id, model, effort, instructions_hash, tools_hash, seen_count,
         prefix_hash, last_text, last_call_ids, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         seen_count = excluded.seen_count,
         prefix_hash = excluded.prefix_hash,
         last_text = excluded.last_text,
         last_call_ids = excluded.last_call_ids,
         updated_at = excluded.updated_at`,
    )
    .run(
      session.sessionId,
      session.model,
      session.effort,
      session.instructionsHash,
      session.toolsHash,
      session.seenCount,
      session.prefixHash,
      session.lastText,
      JSON.stringify(session.lastCallIds),
      now,
      now,
    );
}

type Row = {
  session_id: string;
  seen_count: number;
  prefix_hash: string;
  last_text: string;
  last_call_ids: string;
};

/** Completed sessions with this key whose history is shorter than `inputLength`,
 * most recent first. Callers verify the prefix hash. Unlimited by default:
 * parallel subagents share one key, so a fixed cap hid the session a request
 * actually continues and restarted it from scratch. */
export function findSessions(
  key: SessionKey,
  inputLength: number,
  limit = -1,
): StoredSession[] {
  const rows = open()
    .query(
      `SELECT session_id, seen_count, prefix_hash, last_text, last_call_ids
       FROM sessions
       WHERE model = ? AND effort = ? AND instructions_hash = ? AND tools_hash = ?
         AND seen_count > 0 AND seen_count < ?
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(
      key.model,
      key.effort,
      key.instructionsHash,
      key.toolsHash,
      inputLength,
      limit,
    ) as Row[];
  return rows.map((row) => ({
    ...key,
    sessionId: row.session_id,
    seenCount: row.seen_count,
    prefixHash: row.prefix_hash,
    lastText: row.last_text,
    lastCallIds: JSON.parse(row.last_call_ids) as string[],
  }));
}

function claudeProjectsDir(): string {
  return join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    "projects",
  );
}

/** Keep the completed StructuredOutput result, excluding later failed attempts. */
export function resumeCheckpoint(sessionId: string): string | undefined {
  if (!UUID.test(sessionId)) return undefined;
  try {
    const projects = claudeProjectsDir();
    if (!existsSync(projects)) return undefined;
    for (const project of readdirSync(projects)) {
      const path = join(projects, project, `${sessionId}.jsonl`);
      if (!existsSync(path)) continue;
      const outputs = new Set<string>();
      let checkpoint: string | undefined;
      for (const line of readFileSync(path, "utf8").split("\n")) {
        try {
          const entry = JSON.parse(line);
          const content = entry.message?.content;
          if (!Array.isArray(content) || !UUID.test(entry.uuid ?? "")) continue;
          if (entry.type === "assistant" && !entry.isApiErrorMessage) {
            for (const block of content)
              if (block.type === "tool_use" && block.name === "StructuredOutput") outputs.add(block.id);
          } else if (entry.type === "user") {
            for (const block of content)
              if (block.type === "tool_result" && !block.is_error && outputs.has(block.tool_use_id))
                checkpoint = entry.uuid;
          }
        } catch {}
      }
      return checkpoint;
    }
  } catch {
    // A missing or unreadable cache must not block the normal resume fallback.
    return undefined;
  }
}

/** Delete Claude Code's transcript for a session the proxy created. */
export function deleteTranscript(sessionId: string): void {
  if (!UUID.test(sessionId)) return;
  const projects = claudeProjectsDir();
  if (!existsSync(projects)) return;
  for (const project of readdirSync(projects)) {
    rmSync(join(projects, project, `${sessionId}.jsonl`), { force: true });
    rmSync(join(projects, project, sessionId), { recursive: true, force: true });
  }
}

/** A stored session whose park was retired (dropped-answer.ts): no request may resume
 * it again. The row stays, so pruning still deletes its transcript. */
export function retireStoredSession(sessionId: string): void {
  open().query("UPDATE sessions SET seen_count = 0 WHERE session_id = ?").run(sessionId);
}

/*
 * The dropped-answer fork's cross-process state (claude.ts), shared by every proxy copy
 * through this file. Created and written only with PROXY_DROPPED_ANSWER_FORK on: with it
 * off, none of these tables exists or is touched, and older proxy code ignores them.
 * - pending_drops: a chat whose dropped answer is being decided, until expires_at.
 * - park_threads: the chat each park's stored session belongs to.
 * - resume_claims: a turn that continues a park (live or stored) of a chat, from its claim
 *   until the turn ends, or until expires_at for a process that died holding it.
 * Each check and write below runs in one BEGIN IMMEDIATE transaction, so SQLite orders a
 * reservation against every claim: whichever commits first, the other sees it.
 */
let forkTablesOf: Database | undefined;
function forkDb(): Database {
  const database = open();
  if (forkTablesOf === database) return database;
  database.exec(`CREATE TABLE IF NOT EXISTS pending_drops (
    thread_id TEXT PRIMARY KEY,
    source_session TEXT NOT NULL,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`);
  database.exec(`CREATE TABLE IF NOT EXISTS park_threads (
    session_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL
  )`);
  database.exec(`CREATE TABLE IF NOT EXISTS resume_claims (
    session_id TEXT NOT NULL,
    holder TEXT NOT NULL,
    thread_id TEXT,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, holder)
  )`);
  forkTablesOf = database;
  return database;
}

/** The fork's tables, for tests: which exist in the database now. */
export function forkTablesPresent(): string[] {
  return (open().query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('pending_drops', 'park_threads', 'resume_claims') ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
}

/** A park of `threadId` saved `sessionId`'s row (switch on only). */
export function recordParkThread(sessionId: string, threadId: string): void {
  forkDb()
    .query(`INSERT INTO park_threads (session_id, thread_id) VALUES (?, ?)
      ON CONFLICT(session_id) DO UPDATE SET thread_id = excluded.thread_id`)
    .run(sessionId, threadId);
}

const dropPendingSql = "SELECT 1 FROM pending_drops WHERE thread_id = ? AND expires_at > ?";

/** A live (unexpired) reservation holds `threadId`, from any proxy copy. */
export function dropPending(threadId: string, now = Date.now()): boolean {
  return forkDb().query(dropPendingSql).get(threadId, now) !== null;
}

export type DropReservation = "reserved" | "pending" | "claimed";

/**
 * Reserve `threadId`'s drop of `sourceSession` for `owner` until now + ttlMs, and retire the
 * source's stored row, in one transaction. "pending": another live reservation holds the
 * chat. "claimed": a turn holds an unexpired claim on the source or on any park of the
 * chat (it continues the chat now). Neither of those writes anything.
 */
export function reserveDrop(threadId: string, sourceSession: string, owner: string, ttlMs: number, now = Date.now()): DropReservation {
  const database = forkDb();
  return database.transaction((): DropReservation => {
    const held = database.query("SELECT owner FROM pending_drops WHERE thread_id = ? AND expires_at > ?").get(threadId, now) as { owner: string } | null;
    if (held && held.owner !== owner) return "pending";
    const claimed = database.query("SELECT 1 FROM resume_claims WHERE expires_at > ? AND (session_id = ? OR thread_id = ?)").get(now, sourceSession, threadId);
    if (claimed !== null) return "claimed";
    database.query(`INSERT INTO pending_drops (thread_id, source_session, owner, expires_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET source_session = excluded.source_session, owner = excluded.owner, expires_at = excluded.expires_at`)
      .run(threadId, sourceSession, owner, now + ttlMs);
    database.query("UPDATE sessions SET seen_count = 0 WHERE session_id = ?").run(sourceSession);
    return "reserved";
  }).immediate();
}

/** End `owner`'s reservation of `threadId` (a no-op once ended or taken over). */
export function releaseDrop(threadId: string, owner: string): void {
  forkDb().query("DELETE FROM pending_drops WHERE thread_id = ? AND owner = ?").run(threadId, owner);
}

/**
 * Claim the continuation of `sessionId` for `holder`, a turn of `threadId` (if any), until
 * now + ttlMs. Refused (false, nothing written) when a live reservation holds that chat or
 * the chat the session was parked in, or, for a stored resume, when the row is retired.
 */
export function claimContinuation(
  sessionId: string,
  holder: string,
  threadId: string | undefined,
  stored: boolean,
  ttlMs: number,
  now = Date.now(),
): boolean {
  const database = forkDb();
  return database.transaction((): boolean => {
    if (stored) {
      const row = database.query("SELECT seen_count FROM sessions WHERE session_id = ?").get(sessionId) as { seen_count: number } | null;
      if (!row || row.seen_count <= 0) return false;
    }
    if (threadId !== undefined && database.query(dropPendingSql).get(threadId, now) !== null) return false;
    const parked = database.query("SELECT thread_id FROM park_threads WHERE session_id = ?").get(sessionId) as { thread_id: string } | null;
    if (parked && database.query(dropPendingSql).get(parked.thread_id, now) !== null) return false;
    database.query(`INSERT INTO resume_claims (session_id, holder, thread_id, expires_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id, holder) DO UPDATE SET thread_id = excluded.thread_id, expires_at = excluded.expires_at`)
      .run(sessionId, holder, threadId ?? null, now + ttlMs);
    return true;
  }).immediate();
}

/** End every claim `holder` took. */
export function releaseClaims(holder: string): void {
  forkDb().query("DELETE FROM resume_claims WHERE holder = ?").run(holder);
}

/** A completed StructuredOutput answer: its checkpoint (the uuid of the entry holding
 * the call's successful tool_result), the call's tool_use id, the answer's text, and the
 * uuid of the entry that made the call (undefined when that entry has none). */
export type TranscriptCheckpoint = { uuid: string; toolUseId: string; text: string; callUuid: string | undefined };

export type TranscriptFailure =
  | "transcript-unreadable"
  | "transcript-too-large"
  | "transcript-changed"
  | "transcript-partial"
  | "transcript-malformed";

/** What a whole transcript shows, or why it cannot be trusted; `bytes` is its size (0 when
 * there is no file). `parents` maps every entry's uuid to its parent's: null for an explicit
 * null parentUuid (a root), undefined when the entry has no parentUuid key (never a root). */
export type TranscriptEvidence =
  | {
      ok: true;
      bytes: number;
      checkpoints: TranscriptCheckpoint[];
      parents: Map<string, string | null | undefined>;
      kinds: Map<string, EntryKind>;
    }
  | { ok: false; bytes: number; reason: TranscriptFailure };

/** What a transcript entry is: a user message, a user entry holding tool results, an
 * assistant entry with a tool call, another assistant entry, or anything else. */
export type EntryKind = "user" | "tool-result" | "call" | "assistant" | "other";

function entryKind(entry: { type?: unknown; isApiErrorMessage?: unknown; message?: { content?: unknown } }): EntryKind {
  const content = entry.message?.content;
  const blocks = Array.isArray(content) ? (content as Array<{ type?: unknown }>) : [];
  if (entry.type === "assistant" && !entry.isApiErrorMessage)
    return blocks.some((block) => block?.type === "tool_use") ? "call" : "assistant";
  if (entry.type === "user") return blocks.some((block) => block?.type === "tool_result") ? "tool-result" : "user";
  return "other";
}

/** Lines parsed between yields to the event loop. */
const YIELD_BYTES = 1 << 20;

/**
 * Reads a session's whole transcript without blocking the event loop, at most `maxBytes`
 * of it, and fails closed: a missing file, one over the cap, one whose size, inode or
 * mtime moved while it was read (or that read short), a last line cut short, any line
 * that is not a JSON object, a repeated uuid, a parentUuid that is neither a string nor
 * null, or a StructuredOutput call without string `id` and `input.text` means the
 * transcript cannot anchor a fork. `duringRead` is a test seam: it runs between the read
 * and the second stat.
 */
export async function readTranscriptEvidence(
  sessionId: string,
  maxBytes: number,
  duringRead?: () => void,
): Promise<TranscriptEvidence> {
  const unreadable = { ok: false, bytes: 0, reason: "transcript-unreadable" } as const;
  if (!UUID.test(sessionId)) return unreadable;
  let path: string | undefined;
  let before: Stats | undefined;
  try {
    for (const project of await readdir(claudeProjectsDir())) {
      const candidate = join(claudeProjectsDir(), project, `${sessionId}.jsonl`);
      try {
        before = await stat(candidate);
      } catch {
        continue;
      }
      path = candidate;
      break;
    }
  } catch {
    return unreadable;
  }
  if (!path || !before) return unreadable;
  const bytes = before.size;
  if (bytes > maxBytes) return { ok: false, bytes, reason: "transcript-too-large" };
  let raw: Uint8Array;
  try {
    // Exactly the bytes measured: a line appended since then is not read.
    raw = new Uint8Array(await Bun.file(path).slice(0, bytes).arrayBuffer());
  } catch {
    return { ...unreadable, bytes };
  }
  duringRead?.();
  // The file must be the one measured, unchanged: a write during the read (an append, a
  // rewrite, a rename over it) means these bytes may not be what the fork would resume.
  const changed = { ok: false, bytes, reason: "transcript-changed" } as const;
  let after: Stats;
  try {
    after = await stat(path);
  } catch {
    return changed;
  }
  if (raw.byteLength !== bytes || after.size !== before.size || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs)
    return changed;
  const data = new TextDecoder().decode(raw);
  // The text after the last newline is split off before parsing, whatever the check below
  // decides: an unterminated line is never parsed.
  const lines = data.split("\n");
  const tail = lines.pop();
  if (tail !== "") return { ok: false, bytes, reason: "transcript-partial" };
  const malformed = { ok: false, bytes, reason: "transcript-malformed" } as const;
  const outputs = new Map<string, { text: string; callUuid: string | undefined }>();
  const parents = new Map<string, string | null | undefined>();
  const kinds = new Map<string, EntryKind>();
  const checkpoints: TranscriptCheckpoint[] = [];
  let sinceYield = 0;
  for (const line of lines) {
    sinceYield += line.length;
    if (sinceYield > YIELD_BYTES) {
      sinceYield = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      return malformed;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return malformed;
    if (entry.uuid !== undefined) {
      if (typeof entry.uuid !== "string" || parents.has(entry.uuid)) return malformed;
      // A missing key stays undefined, apart from an explicit null: only null is a root.
      const parent = "parentUuid" in entry ? entry.parentUuid : undefined;
      if (parent !== undefined && parent !== null && typeof parent !== "string") return malformed;
      parents.set(entry.uuid, parent);
      kinds.set(entry.uuid, entryKind(entry));
    }
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    if (entry.type === "assistant" && !entry.isApiErrorMessage) {
      for (const block of content) {
        if (block?.type !== "tool_use" || block.name !== "StructuredOutput") continue;
        if (typeof block.id !== "string" || typeof block.input?.text !== "string") return malformed;
        outputs.set(block.id, { text: block.input.text, callUuid: typeof entry.uuid === "string" ? entry.uuid : undefined });
      }
    } else if (entry.type === "user" && typeof entry.uuid === "string" && UUID.test(entry.uuid)) {
      for (const block of content) {
        const call = block?.type === "tool_result" && !block.is_error ? outputs.get(block.tool_use_id) : undefined;
        if (call) checkpoints.push({ uuid: entry.uuid, toolUseId: block.tool_use_id, ...call });
      }
    }
  }
  return { ok: true, bytes, checkpoints, parents, kinds };
}

/**
 * Forget sessions idle longer than `maxAgeMs` and delete their transcripts.
 * Past Claude Code's 1-hour cache TTL a resume would miss the cache anyway.
 */
export function pruneSessions(
  maxAgeMs: number,
  keep: ReadonlySet<string>,
): number {
  const database = open();
  const expired = (
    database
      .query("SELECT session_id FROM sessions WHERE updated_at < ?")
      .all(Date.now() - maxAgeMs) as Array<{ session_id: string }>
  )
    .map((row) => row.session_id)
    .filter((id) => !keep.has(id));
  // A park older than retention names a session whose transcript is gone anyway.
  database.query("DELETE FROM thread_parks WHERE parked_at < ?").run(Date.now() - maxAgeMs);
  const remove = database.query("DELETE FROM sessions WHERE session_id = ?");
  for (const id of expired) {
    deleteTranscript(id);
    remove.run(id);
  }
  return expired.length;
}

