import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  injectBlock,
  loadConfig,
  messageKeys,
  renderBlock,
  type PlateActivityConfig,
  type PlateEvent,
} from "./plate-activity.mjs";
import { type GateEvent, gateEvents } from "./hygiene";
import { loadState } from "./hygiene-gate";
import { fetchRemoteState, remoteGate } from "./hygiene-remote";
import { isCompactionRequest } from "./request";
import { stateDir } from "./sessions";
import type { ResponsesRequest } from "./types";
import { wallTime } from "./zone";

/**
 * Durable half of the plate-activity block (see plate-activity.mjs).
 *
 * Codex replays history without the text we injected, so every block is
 * stored against (thread, message) and re-applied to that same message on
 * every later request; otherwise the cached prefix would change each turn.
 * A message seen with nothing to report stores a null block for the same
 * reason: events that arrive mid-turn must wait for the next message rather
 * than appear in one already sent.
 *
 * The per-thread cursor advances only when a response using the block
 * succeeds. Until then a retry gets the identical block, and a newer message
 * replaces the unacknowledged one so its events are reported exactly once.
 * Blocks on older messages are re-applied too, since they stay in history.
 *
 * Hygiene gate outcomes (accepted, rejected, BYPASS, DELAY) join the same
 * block. They live in the gate's state, not plate, so they have their own
 * time cursor. A photo's time is when its check started, and the record lands
 * only after the classifier answers, so each read looks back HYGIENE_LAG_MS
 * past the cursor and skips the keys earlier blocks already reported.
 */

const PAGE = 100; // plate's /api/events returns at most this many, newest first.
const FETCH_TIMEOUT_MS = 1500;
const RETAIN_DAYS = 60;
const HYGIENE_LAG_MS = 5 * 60_000;
/** dhg3 §11: an admission owns its block this long; then the row is `expired`, never deleted. */
const ADMIT_OWNER_MS = 3_600_000;
/** dhg3 §11: a range rendered this many times is committed as `expired_cap`. */
const ADMIT_RENDERS = 3;
const RELEASED_KEEP_DAYS = 7;

/**
 * Gate outcomes in (since, until], or null when the gate's state isn't known
 * (a follower whose authority didn't answer). Injected by tests; never throws.
 */
export type HygieneSource = (since: number, until: number) => GateEvent[] | null | Promise<GateEvent[] | null>;

const gateSource: HygieneSource = async (since, until) => {
  try {
    const remote = remoteGate();
    // A follower asks the authority now, as briefly as plate itself is asked.
    const state = remote ? await fetchRemoteState(remote, FETCH_TIMEOUT_MS) : loadState();
    return state ? gateEvents(state, since, until) : null;
  } catch (error) {
    console.error("plate-activity: hygiene state unavailable:", (error as Error).name);
    return null;
  }
};

let db: Database | undefined;
let dbPath = "";

function open(): Database {
  const directory = stateDir();
  const path = join(directory, "plate-activity.sqlite");
  if (db && dbPath === path) return db;
  db?.close();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  db = new Database(path, { create: true });
  dbPath = path;
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 2000");
  db.exec(`CREATE TABLE IF NOT EXISTS cursors (
    thread_id TEXT PRIMARY KEY,
    event_id INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS blocks (
    thread_id TEXT NOT NULL,
    message_key TEXT NOT NULL,
    block TEXT,
    through_id INTEGER NOT NULL,
    committed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, message_key)
  )`);
  // Added with hygiene events; older stores gain the columns in place.
  const has = (table: string, column: string) =>
    db!
      .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .some((c) => c.name === column);
  if (!has("cursors", "hygiene_at")) db.exec("ALTER TABLE cursors ADD COLUMN hygiene_at INTEGER");
  if (!has("blocks", "hygiene_through"))
    db.exec("ALTER TABLE blocks ADD COLUMN hygiene_through INTEGER");
  if (!has("blocks", "hygiene_keys")) db.exec("ALTER TABLE blocks ADD COLUMN hygiene_keys TEXT");
  // dhg3 §11: admit-path rows (`cm:<dispatch>` keys). Codex rows leave them null.
  for (const [column, type] of [["owner", "TEXT"], ["owner_until", "INTEGER"], ["renders", "INTEGER"], ["status", "TEXT"], ["from_id", "INTEGER"]])
    if (!has("blocks", column)) db.exec(`ALTER TABLE blocks ADD COLUMN ${column} ${type}`);
  db.query("DELETE FROM blocks WHERE committed = 1 AND created_at < ?").run(
    new Date(Date.now() - RETAIN_DAYS * 86_400_000).toISOString(),
  );
  db.query("DELETE FROM blocks WHERE status = 'released' AND created_at < ?").run(
    new Date(Date.now() - RELEASED_KEEP_DAYS * 86_400_000).toISOString(),
  );
  return db;
}

type BlockRow = {
  block: string | null;
  through_id: number;
  hygiene_through: number | null;
  committed: number;
};

const getRow = (threadId: string, key: string) =>
  open()
    .query<BlockRow, [string, string]>(
      "SELECT block, through_id, hygiene_through, committed FROM blocks WHERE thread_id = ? AND message_key = ?",
    )
    .get(threadId, key);

const storedBlocks = (threadId: string) =>
  new Map(
    open()
      .query<{ message_key: string; block: string }, [string]>(
        "SELECT message_key, block FROM blocks WHERE thread_id = ? AND block IS NOT NULL",
      )
      .all(threadId)
      .map((row) => [row.message_key, row.block]),
  );

const cursorRow = (threadId: string) =>
  open()
    .query<{ event_id: number; hygiene_at: number | null }, [string]>(
      "SELECT event_id, hygiene_at FROM cursors WHERE thread_id = ?",
    )
    .get(threadId);
const getCursor = (threadId: string) => cursorRow(threadId)?.event_id;

/** Gate event keys already sent to this thread, within the look-back window. */
function reportedKeys(threadId: string): Set<string> {
  const rows = open()
    .query<{ hygiene_keys: string }, [string]>(
      "SELECT hygiene_keys FROM blocks WHERE thread_id = ? AND committed = 1 AND hygiene_keys IS NOT NULL",
    )
    .all(threadId);
  return new Set(rows.flatMap((row) => JSON.parse(row.hygiene_keys) as string[]));
}

async function fetchEvents(plateUrl: string, since: number): Promise<PlateEvent[]> {
  const url = new URL("/api/events", plateUrl);
  url.searchParams.set("since", String(since));
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`plate events returned HTTP ${response.status}`);
  const events = (await response.json()) as PlateEvent[];
  if (!Array.isArray(events)) throw new Error("plate events returned a non-array");
  return events.sort((a, b) => a.id - b.id);
}

type Fresh = {
  block: string | null;
  through: number;
  /** Gate cursor this block covers up to, or null to leave it where it is. */
  hygieneThrough: number | null;
  hygieneKeys: string[];
};

/** Block text for a message not seen before, and the event id it covers. */
async function freshBlock(
  config: PlateActivityConfig,
  threadId: string,
  hygiene: HygieneSource,
  now: number,
): Promise<Fresh> {
  const row = cursorRow(threadId);
  if (!row) {
    // First message in scope: start from now rather than replaying plate's history.
    const latest = (await fetchEvents(config.plateUrl, 0)).at(-1)?.id ?? 0;
    open()
      .query("INSERT OR IGNORE INTO cursors (thread_id, event_id, hygiene_at) VALUES (?, ?, ?)")
      .run(threadId, latest, now);
    return { block: null, through: latest, hygieneThrough: now, hygieneKeys: [] };
  }
  const cursor = row.event_id;
  const events = await fetchEvents(config.plateUrl, cursor);
  // A thread in scope before gate events existed starts its gate cursor now.
  const since = row.hygiene_at;
  const seen = since === null ? new Set<string>() : reportedKeys(threadId);
  const reported = since === null ? [] : await hygiene(since - HYGIENE_LAG_MS, now);
  // Unknown gate state: report no gate events and leave the gate cursor where it is.
  const gate = (reported ?? []).filter((e) => !seen.has(e.key));
  const truncated = events.length >= PAGE && events[0].id > cursor + 1;
  return {
    // The zone-database clock, not bun's Intl (src/zone.ts).
    block: renderBlock(events, { timeZone: config.timeZone, truncated, hygiene: gate, clock: wallTime }),
    through: events.at(-1)?.id ?? cursor,
    hygieneThrough: reported === null ? null : now,
    hygieneKeys: gate.map((e) => e.key),
  };
}

export type PreparedActivity = {
  request: ResponsesRequest;
  /** Call once the model's response succeeded; advances the thread's cursor. */
  commit(): void;
};

const unchanged = (request: ResponsesRequest): PreparedActivity => ({
  request,
  commit() {},
});

/**
 * Adds the thread's plate-activity block to Alex's newest message. Never
 * throws: plate being down or the store failing must not fail the turn.
 * Errors are logged without event text, which can contain private notes.
 */
export async function preparePlateActivity(
  request: ResponsesRequest,
  config: PlateActivityConfig | null = loadConfig(),
  hygiene: HygieneSource = gateSource,
): Promise<PreparedActivity> {
  const threadId = request.prompt_cache_key;
  if (!config || typeof threadId !== "string" || !config.threads.has(threadId))
    return unchanged(request);
  const messages = messageKeys(request.input);
  const target = messages.at(-1);
  // A block already present came from an upstream hook that owns its commit.
  if (!target || messages.some((message) => message.hasBlock)) return unchanged(request);
  try {
    if (!getRow(threadId, target.key)) {
      // Compaction only summarizes; a new block belongs on a real turn.
      if (isCompactionRequest(request)) return reapply(request, threadId, messages);
      let fresh: Fresh;
      try {
        fresh = await freshBlock(config, threadId, hygiene, Date.now());
      } catch (error) {
        console.error("plate-activity: events unavailable:", (error as Error).name);
        // Pin "nothing" to this message so a later loop request cannot add
        // text to it; -1 leaves an unset cursor unset.
        fresh = {
          block: null,
          through: getCursor(threadId) ?? -1,
          hygieneThrough: null,
          hygieneKeys: [],
        };
      }
      const store = open();
      store.transaction(() => {
        // An unanswered earlier message's events move to this newer one. Admit rows (`cm:`)
        // are never deleted here: their receipts are kept (dhg3 §11).
        store
          .query("DELETE FROM blocks WHERE thread_id = ? AND committed = 0 AND message_key != ? AND message_key NOT LIKE 'cm:%'")
          .run(threadId, target.key);
        store
          .query(
            "INSERT OR IGNORE INTO blocks (thread_id, message_key, block, through_id, hygiene_through, hygiene_keys, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            threadId,
            target.key,
            fresh.block,
            fresh.through,
            fresh.hygieneThrough,
            fresh.hygieneKeys.length ? JSON.stringify(fresh.hygieneKeys) : null,
            new Date().toISOString(),
          );
      })();
    }
    const prepared = reapply(request, threadId, messages);
    return { ...prepared, commit: () => commitPlateActivity(threadId, target.key) };
  } catch (error) {
    console.error("plate-activity: store unavailable:", (error as Error).name);
    return unchanged(request);
  }
}

/** Puts each stored block back on its message, exactly as first sent. */
function reapply(
  request: ResponsesRequest,
  threadId: string,
  messages: { index: number; key: string }[],
): PreparedActivity {
  const blocks = storedBlocks(threadId);
  let result = request;
  for (const message of messages) {
    const block = blocks.get(message.key);
    if (block) result = injectBlock(result as ResponsesRequest & { input: unknown[] }, message.index, block);
  }
  return unchanged(result);
}

export function commitPlateActivity(threadId: string, key: string): void {
  try {
    const store = open();
    store.transaction(() => {
      const row = getRow(threadId, key);
      if (!row || row.committed) return;
      store
        .query("UPDATE blocks SET committed = 1 WHERE thread_id = ? AND message_key = ?")
        .run(threadId, key);
      advanceCursor(store, threadId, row);
    })();
  } catch (error) {
    console.error("plate-activity: commit failed:", (error as Error).name);
  }
}

/** Moves the thread's cursors past a block's range; never backwards (a delayed commit uses `max`). */
function advanceCursor(store: Database, threadId: string, row: Pick<BlockRow, "through_id" | "hygiene_through">): void {
  if (row.through_id < 0) return;
  store
    .query(
      `INSERT INTO cursors (thread_id, event_id, hygiene_at) VALUES (?, ?, ?)
       ON CONFLICT (thread_id) DO UPDATE SET
         event_id = max(event_id, excluded.event_id),
         hygiene_at = coalesce(max(hygiene_at, excluded.hygiene_at), excluded.hygiene_at, hygiene_at)`,
    )
    .run(threadId, row.through_id, row.hygiene_through);
}

// ---- dhg3 §11: plate on the admit path ----
//
// One admission owns a `cm:<dispatch>` row (`reserved`, `owner_until` an hour on). While it
// holds a block, other admissions in the thread pin null. Ownership that lapses becomes
// `expired`; the row stays as evidence and the range may render again, at most once per
// expired owner, and a range rendered 3 times is committed as `expired_cap` instead. The
// daemon's outbox commits on Landed and releases on proved non-delivery. This is always the
// chat machine's own store: plate never hops to the gate authority.

type AdmitStatus = "reserved" | "landed" | "committed" | "released" | "expired" | "expired_cap";
type AdmitRow = BlockRow & { owner: string | null; owner_until: number | null; renders: number | null; status: AdmitStatus | null; from_id: number | null };
export type AdmitPlateTurn = { thread: string; dispatch: string; evalId: string; previous?: string };

const admitKey = (dispatch: string) => `cm:${dispatch}`;
/** The generation in an evalId `thread/dispatch/generation`; -1 when unreadable. */
const generationOf = (evalId: string | null) => {
  const n = Number(evalId?.slice(evalId.lastIndexOf("/") + 1));
  return Number.isSafeInteger(n) ? n : -1;
};
/** A successor of the row's owner: its named `previous`, or a later generation of the dispatch (M3 r2). */
const succeeds = (turn: AdmitPlateTurn, owner: string | null) =>
  owner === null || turn.previous === owner || generationOf(turn.evalId) > generationOf(owner);
const admitRow = (threadId: string, key: string) =>
  open()
    .query<AdmitRow, [string, string]>(
      "SELECT block, through_id, hygiene_through, committed, owner, owner_until, renders, status, from_id FROM blocks WHERE thread_id = ? AND message_key = ?",
    )
    .get(threadId, key);
/** The dispatch an evalId (`<thread>/<dispatch>/<generation>`) names in `thread`, or null. */
export function admitDispatch(threadId: string, evalId: string): string | null {
  if (!evalId.startsWith(`${threadId}/`)) return null;
  const rest = evalId.slice(threadId.length + 1).split("/");
  return rest.length === 2 && rest[0] && /^\d+$/.test(rest[1]) ? rest[0] : null;
}

/** Another admission of the thread holds an unexpired block. */
const heldByOther = (store: Database, threadId: string, key: string, now: number) =>
  !!store
    .query(
      "SELECT 1 FROM blocks WHERE thread_id = ? AND message_key LIKE 'cm:%' AND message_key != ? AND status = 'reserved' AND block IS NOT NULL AND owner_until > ? LIMIT 1",
    )
    .get(threadId, key, now);

/**
 * The plate block for an admitted (forwarded) message: a string, null for nothing to show, or
 * undefined when the thread is out of plate's scope (the answer then has no `plate`). The same
 * message always gets the same bytes. Never throws: plate or its store failing must not fail
 * the admission.
 */
export async function renderAdmitPlate(
  turn: AdmitPlateTurn,
  config: PlateActivityConfig | null = loadConfig(),
  hygiene: HygieneSource = gateSource,
): Promise<string | null | undefined> {
  if (!config || !config.threads.has(turn.thread)) return undefined;
  const key = admitKey(turn.dispatch);
  const { thread } = turn;
  try {
    const store = open();
    const now = Date.now();
    const pin = (block: string | null, fresh: Fresh | null, from: number | null, renders: number) =>
      store
        .query(
          `INSERT OR IGNORE INTO blocks (thread_id, message_key, block, through_id, hygiene_through, hygiene_keys, created_at, owner, owner_until, renders, status, from_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?)`,
        )
        .run(thread, key, block, fresh?.through ?? -1, fresh?.hygieneThrough ?? null, fresh?.hygieneKeys.length ? JSON.stringify(fresh.hygieneKeys) : null, new Date(now).toISOString(), turn.evalId, now + ADMIT_OWNER_MS, renders, from);
    // 1. This message already has a row: same bytes. A retry or the next generation takes
    //    ownership (not a render); a released or lapsed row is reserved again.
    const known = store.transaction((): { block: string | null } | null => {
      store.query("UPDATE blocks SET status = 'expired' WHERE thread_id = ? AND status = 'reserved' AND owner_until <= ?").run(thread, now);
      const row = admitRow(thread, key);
      if (!row) return null;
      if (row.status === "released" || row.status === "expired")
        store.query("UPDATE blocks SET status = 'reserved', owner = ?, owner_until = ? WHERE thread_id = ? AND message_key = ?").run(turn.evalId, now + ADMIT_OWNER_MS, thread, key);
      // An older generation's late retry reads its pinned bytes and leaves the owner alone, so its
      // release can't free a later generation's block.
      else if (row.status === "reserved" && row.owner !== turn.evalId && succeeds(turn, row.owner))
        store.query("UPDATE blocks SET owner = ? WHERE thread_id = ? AND message_key = ?").run(turn.evalId, thread, key);
      return { block: row.block };
    })();
    if (known) return known.block;
    // 2. Another admission holds a block: this one pins null.
    // 3. The render cap: the range from the cursor rendered 3 times is committed as expired_cap.
    const start = store.transaction((): { from: number | null; renders: number } | null => {
      if (heldByOther(store, thread, key, now)) {
        pin(null, null, null, 0);
        return null;
      }
      const range = () => {
        const from = getCursor(thread) ?? null;
        const last =
          from === null
            ? undefined
            : store
                .query<{ message_key: string; renders: number; through_id: number; hygiene_through: number | null }, [string, number]>(
                  "SELECT message_key, renders, through_id, hygiene_through FROM blocks WHERE thread_id = ? AND message_key LIKE 'cm:%' AND status = 'expired' AND block IS NOT NULL AND from_id = ? ORDER BY renders DESC LIMIT 1",
                )
                .get(thread, from) ?? undefined;
        return { from, last };
      };
      let { from, last } = range();
      if (last && last.renders >= ADMIT_RENDERS) {
        store.query("UPDATE blocks SET status = 'expired_cap', committed = 1 WHERE thread_id = ? AND message_key = ?").run(thread, last.message_key);
        advanceCursor(store, thread, last);
        ({ from, last } = range());
      }
      return { from, renders: (last?.renders ?? 0) + 1 };
    })();
    if (!start) return null;
    let fresh: Fresh;
    try {
      fresh = await freshBlock(config, thread, hygiene, now);
    } catch (error) {
      console.error("plate-activity: events unavailable:", (error as Error).name);
      fresh = { block: null, through: -1, hygieneThrough: null, hygieneKeys: [] };
    }
    // A concurrent admission may have reserved while plate answered: then this one pins null.
    return store.transaction(() => {
      if (fresh.block !== null && heldByOther(store, thread, key, now)) pin(null, null, null, 0);
      else pin(fresh.block, fresh, start.from, fresh.block === null ? 0 : start.renders);
      return admitRow(thread, key)?.block ?? null;
    })();
  } catch (error) {
    console.error("plate-activity: admit store unavailable:", (error as Error).name);
    return null;
  }
}

/**
 * `plate_commit` from the daemon's outbox on Landed. A delayed commit on an expired row still
 * advances the cursor (`max`). Throws on a storage error so the route answers 503 and the
 * outbox retries; Codex's `commitPlateActivity` keeps its swallow-and-return.
 */
export function commitAdmitPlate(threadId: string, evalId: string): "committed" | "already" | "released" {
  const dispatch = admitDispatch(threadId, evalId);
  if (!dispatch) return "released";
  const key = admitKey(dispatch);
  const store = open();
  return store.transaction(() => {
    const row = admitRow(threadId, key);
    if (!row || row.status === "released") return "released" as const;
    if (row.status === "committed" || row.status === "expired_cap" || row.committed) return "already" as const;
    store.query("UPDATE blocks SET status = 'committed', committed = 1 WHERE thread_id = ? AND message_key = ?").run(threadId, key);
    advanceCursor(store, threadId, row);
    return "committed" as const;
  })();
}

/** `plate_release` on proved non-delivery: only the current owner's row, kept 7 days. Throws on a storage error. */
export function releaseAdmitPlate(threadId: string, evalId: string): "released" | "already" | "committed" {
  const dispatch = admitDispatch(threadId, evalId);
  if (!dispatch) return "already";
  const key = admitKey(dispatch);
  const store = open();
  return store.transaction(() => {
    const row = admitRow(threadId, key);
    if (!row) return "already" as const;
    if (row.status === "committed" || row.status === "expired_cap" || row.committed) return "committed" as const;
    if (row.owner !== evalId || (row.status !== "reserved" && row.status !== "expired")) return "already" as const;
    store.query("UPDATE blocks SET status = 'released' WHERE thread_id = ? AND message_key = ?").run(threadId, key);
    return "released" as const;
  })();
}

/** For tests: the open store (fault injection with `PRAGMA query_only`). */
export const plateDbForTests = () => open();

/** For tests: drop the cached handle so a new PROXY_STATE_DIR takes effect. */
export function closePlateActivityDb(): void {
  db?.close();
  db = undefined;
  dbPath = "";
}
