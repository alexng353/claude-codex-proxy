import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isUnavailable, listAccounts, markAuthFailed, markLimited } from "./accounts";
import { credentialStatus } from "./auth-health";
import { gateRequest } from "./hygiene-gate";
import { markOutageKeys, outageKeys, remoteGate, sendOutageTicket } from "./hygiene-remote";
import { validateRequest } from "./request";
import { scrubRequest } from "./scrub.mjs";
import { pinThreadAccount, stateDir, threadPin } from "./sessions";

const lifetime = 24 * 60 * 60 * 1000;
let database: Database | undefined;
let databasePath: string | undefined;

function ledger() {
  const dir = stateDir();
  const path = join(dir, "native-turns.sqlite");
  if (database && databasePath === path) return database;
  database?.close();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true });
  chmodSync(path, 0o600);
  db.exec("PRAGMA busy_timeout=2000");
  db.exec(`CREATE TABLE IF NOT EXISTS turns (
    thread TEXT NOT NULL, dispatch TEXT NOT NULL, digest TEXT NOT NULL,
    lease TEXT NOT NULL, expires INTEGER NOT NULL, decision TEXT,
    outcome TEXT, failure TEXT, PRIMARY KEY(thread,dispatch))`);
  db.transaction(() => {
    const columns = db.query("PRAGMA table_info(turns)").all() as { name: string }[];
    for (const [name, type] of [
      ["owner", "TEXT"],
      ["owner_until", "INTEGER"],
      ["ticket", "TEXT"],
      ["authority", "TEXT"],
      ["local_pending", "INTEGER DEFAULT 0"],
    ]) {
      if (!columns.some((c) => c.name === name)) db.exec("ALTER TABLE turns ADD COLUMN " + name + " " + type);
    }
    // Pre-release ledgers could contain complete transcripts. Expire unsettled legacy decisions.
    db.exec("DELETE FROM turns WHERE decision IS NOT NULL AND json_type(decision,'$.original') IS NOT NULL");
  }).immediate();
  database = db;
  databasePath = path;
  return db;
}

type Row = {
  digest: string;
  lease: string;
  decision: string | null;
  owner: string | null;
  owner_until: number | null;
  outcome: string | null;
  failure: string | null;
  ticket: string | null;
  authority: string | null;
};
type Summary = { account: string; effective: string; keys: string[] };
const rowFor = (db: Database, thread: string, dispatch: string) =>
  db
    .query("SELECT * FROM turns WHERE thread=? AND dispatch=? AND expires>?")
    .get(thread, dispatch, Date.now()) as Row | null;
const held = (reason: string, text?: string) =>
  Response.json({ action: "held", retryable: true, reason, ...(text === undefined ? {} : { text }) });
const conflict = () =>
  Response.json(
    { error: "Conflicting or expired native dispatch. Retry with a new dispatch ID." },
    { status: 409 },
  );
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const ownershipMs = 95_000;
function accountFor(thread: string) {
  const pin = threadPin(thread);
  const accounts = listAccounts();
  const pinned = accounts.find((a) => a.name === pin?.account);
  const login = (a: (typeof accounts)[number]) => {
    const c = credentialStatus(a);
    return c.authMode === "login" && c.state === "present";
  };
  if (!pin || !pinned || !login(pinned)) return;
  const account = isUnavailable(pinned) ? accounts.find((a) => !isUnavailable(a) && login(a)) : pinned;
  if (!account) return;
  if (account.name !== pin.account) pinThreadAccount(thread, account.name, pin.account, pin.generation);
  const current = threadPin(thread);
  if (current?.account === account.name && current.generation === pin.generation)
    return { account, generation: current.generation };
}

export async function prepare(thread: string, dispatch: string, value: unknown): Promise<Response> {
  if (process.env.SECRET_SCRUB_DISABLE === "1") return held("Native turn scrubbing unavailable");
  const request = scrubRequest(validateRequest(value));
  if (request.prompt_cache_key !== thread || !Array.isArray(request.input))
    return Response.json({ error: "Invalid transcript or thread key" }, { status: 400 });
  const db = ledger(),
    digest = hash(request),
    owner = randomUUID();
  const reservation = db
    .transaction(() => {
      const now = Date.now();
      db.query("DELETE FROM turns WHERE expires<=?").run(now);
      const row = rowFor(db, thread, dispatch);
      if (row && row.digest !== digest) return conflict();
      if (row?.outcome) return Response.json({ action: "finished", outcome: row.outcome });
      if (row?.owner && (row.owner_until ?? 0) > now) return held("Native dispatch preparation is pending");
      if (row)
        db.query("UPDATE turns SET owner=?,owner_until=? WHERE thread=? AND dispatch=?").run(
          owner,
          now + ownershipMs,
          thread,
          dispatch,
        );
      else
        db.query(
          "INSERT INTO turns(thread,dispatch,digest,lease,expires,owner,owner_until) VALUES(?,?,?,?,?,?,?)",
        ).run(thread, dispatch, digest, owner, now + lifetime, owner, now + ownershipMs);
      return row;
    })
    .immediate();
  if (reservation instanceof Response) return reservation;
  try {
    const base = remoteGate();
    const gate = await gateRequest(request, { deferOutageDelivery: true });
    if (rowFor(db, thread, dispatch)?.owner !== owner) return conflict();
    if (gate.action === "respond") return held("Hygiene gate", gate.text);
    const pin = accountFor(thread);
    if (!pin) return held("No usable login-backed Claude account");
    const effective = scrubRequest(gate.request),
      unavailable = !!gate.gateUnavailable;
    const previous = reservation?.decision ? (JSON.parse(reservation.decision) as Summary) : null;
    const signature = hash([effective, pin.account.name, pin.account.dir, pin.generation, unavailable, base]);
    const lease = previous?.effective === signature ? reservation!.lease : owner;
    const summary: Summary = {
      account: pin.account.name,
      effective: signature,
      keys: unavailable ? outageKeys(effective) : [],
    };
    const saved = db
      .query(
        "UPDATE turns SET lease=?,decision=?,owner=NULL,owner_until=NULL,ticket=?,authority=? WHERE thread=? AND dispatch=? AND owner=?",
      )
      .run(lease, JSON.stringify(summary), gate.deliveryTicket ?? null, base, thread, dispatch, owner);
    if (!saved.changes) return conflict();
    return Response.json({
      action: "forward",
      accountName: pin.account.name,
      accountDir: pin.account.dir,
      request: effective,
      lease,
      gateUnavailable: unavailable,
    });
  } finally {
    // Holds and errors invalidate the previous lease. A stale worker cannot delete its successor.
    db.query("DELETE FROM turns WHERE thread=? AND dispatch=? AND owner=?").run(thread, dispatch, owner);
  }
}

async function deliverTicket(db: Database, base: string, ticket: string, keys: string[]) {
  if (await sendOutageTicket(base, ticket, keys))
    db.query("UPDATE turns SET ticket=NULL WHERE ticket=? AND authority=? AND outcome='dispatched'").run(
      ticket,
      base,
    );
}
export async function retryNativeReceipts(base: string) {
  const db = ledger();
  const pending = db
    .query("SELECT thread,dispatch,decision FROM turns WHERE local_pending=1 AND outcome='dispatched'")
    .all() as { thread: string; dispatch: string; decision: string }[];
  for (const row of pending)
    acknowledgeLocal(db, row.thread, row.dispatch, JSON.parse(row.decision) as Summary);
  const rows = db
    .query(
      "SELECT ticket,decision FROM turns WHERE authority=? AND ticket IS NOT NULL AND outcome='dispatched' AND expires>? LIMIT 32",
    )
    .all(base, Date.now()) as { ticket: string; decision: string }[];
  for (const row of rows)
    await deliverTicket(db, base, row.ticket, (JSON.parse(row.decision) as Summary).keys);
}

function acknowledgeLocal(db: Database, thread: string, dispatch: string, summary: Summary) {
  if (!markOutageKeys(summary.keys)) return;
  db.query("UPDATE turns SET local_pending=0 WHERE thread=? AND dispatch=? AND outcome='dispatched'").run(
    thread,
    dispatch,
  );
}
export async function finish(
  thread: string,
  dispatch: string,
  lease: unknown,
  outcome: unknown,
  failure?: unknown,
): Promise<Response> {
  if (
    typeof lease !== "string" ||
    (failure !== undefined &&
      (outcome !== "abandoned" || (failure !== "auth_failed" && failure !== "rate_limited"))) ||
    !["dispatched", "abandoned", "auth_failed", "rate_limited"].includes(String(outcome))
  )
    return Response.json({ error: "Invalid native receipt" }, { status: 400 });
  const db = ledger();
  const result = db
    .transaction(() => {
      const row = rowFor(db, thread, dispatch);
      if (!row?.decision || row.owner || row.lease !== lease) return conflict();
      const summary = JSON.parse(row.decision) as Summary;
      const reported = outcome === "abandoned" ? failure : outcome === "dispatched" ? undefined : outcome;
      if (row.outcome && (outcome === "dispatched" || outcome === "abandoned") && row.outcome !== outcome)
        return conflict();
      if (reported !== undefined) {
        if (
          (outcome !== "abandoned" && row.outcome !== "dispatched") ||
          (row.failure && row.failure !== reported)
        )
          return conflict();
        if (!row.failure) {
          const account = listAccounts().find((a) => a.name === summary.account);
          if (!account) return conflict();
          if (reported === "auth_failed") markAuthFailed(account);
          else markLimited(account);
          db.query("UPDATE turns SET failure=? WHERE thread=? AND dispatch=?").run(
            String(reported),
            thread,
            dispatch,
          );
        }
      }
      if (outcome === "dispatched" || outcome === "abandoned") {
        if (!row.outcome) {
          db.query(
            "UPDATE turns SET outcome=?, local_pending=?, ticket=CASE WHEN ?='dispatched' THEN ticket END WHERE thread=? AND dispatch=?",
          ).run(outcome, outcome === "dispatched" && summary.keys.length ? 1 : 0, outcome, thread, dispatch);
        }
        if (outcome === "dispatched") return { ticket: row.ticket, base: row.authority, summary };
      }
    })
    .immediate();
  if (result instanceof Response) return result;
  if (result) {
    if (result.summary.keys?.length) acknowledgeLocal(db, thread, dispatch, result.summary);
    if (result.ticket && result.base)
      await deliverTicket(db, result.base, result.ticket, result.summary.keys);
  }
  return Response.json({ ok: true });
}
