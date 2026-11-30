import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isUnavailable, listAccounts, markAuthFailed, markLimited } from "./accounts";
import { credentialStatus } from "./auth-health";
import { gateRequest } from "./hygiene-gate";
import { acknowledgeOutageDelivery } from "./hygiene-remote";
import { validateRequest } from "./request";
import { scrubRequest } from "./scrub.mjs";
import { pinThreadAccount, stateDir, threadPin } from "./sessions";
import type { ResponsesRequest } from "./types";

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
  database = db;
  databasePath = path;
  return db;
}

type Decision =
  | { action: "respond"; text: string; original: ResponsesRequest["input"] }
  | {
      action: "forward";
      accountName: string;
      accountDir: string;
      original: ResponsesRequest["input"];
      request: ResponsesRequest;
      lease: string;
      gateUnavailable: boolean;
    };
type Row = {
  digest: string;
  lease: string;
  decision: string | null;
  outcome: string | null;
  failure: string | null;
};
const rowFor = (db: Database, thread: string, dispatch: string) =>
  db
    .query(
      "SELECT digest,lease,decision,outcome,failure FROM turns WHERE thread=? AND dispatch=? AND expires>?",
    )
    .get(thread, dispatch, Date.now()) as Row | null;
const held = (reason: string) => Response.json({ action: "held", retryable: true, reason });
const conflict = () => Response.json({ error: "Conflicting or expired native dispatch" }, { status: 409 });

export async function prepare(thread: string, dispatch: string, value: unknown): Promise<Response> {
  if (process.env.SECRET_SCRUB_DISABLE === "1") return held("Native turn scrubbing unavailable");
  const request = scrubRequest(validateRequest(value));
  if (request.prompt_cache_key !== thread || !Array.isArray(request.input))
    return Response.json({ error: "Invalid transcript or thread key" }, { status: 400 });
  const db = ledger();
  const now = Date.now();
  db.query("DELETE FROM turns WHERE expires<=?").run(now);
  const digest = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const lease = randomUUID();
  const reserved = db
    .query("INSERT OR IGNORE INTO turns(thread,dispatch,digest,lease,expires) VALUES(?,?,?,?,?)")
    .run(thread, dispatch, digest, lease, now + lifetime).changes;
  if (!reserved) {
    const row = rowFor(db, thread, dispatch);
    if (!row || row.digest !== digest) return conflict();
    if (row.outcome) return Response.json({ action: "finished", outcome: row.outcome });
    return row.decision
      ? Response.json(JSON.parse(row.decision))
      : held("Native dispatch preparation is pending");
  }
  try {
    const gate = await gateRequest(request, { deferOutageDelivery: true });
    let decision: Decision;
    if (gate.action === "respond") {
      decision = { action: "respond", text: gate.text, original: request.input };
    } else {
      const pin = threadPin(thread);
      const accounts = listAccounts().filter(
        (account) => !isUnavailable(account) && credentialStatus(account).authMode === "login",
      );
      const account = accounts.find((a) => a.name === pin?.account) ?? accounts[0];
      if (!pin || !account) return held("No usable login-backed Claude account");
      if (pin.account !== account.name) pinThreadAccount(thread, account.name, pin.account, pin.generation);
      const current = threadPin(thread);
      if (current?.account !== account.name || current.generation !== pin.generation)
        return held("Claude account pin changed during preparation");
      decision = {
        action: "forward",
        accountName: account.name,
        accountDir: account.dir,
        original: request.input,
        request: scrubRequest(gate.request),
        lease,
        gateUnavailable: !!gate.gateUnavailable,
      };
    }
    db.query("UPDATE turns SET decision=? WHERE thread=? AND dispatch=? AND lease=?").run(
      JSON.stringify(decision),
      thread,
      dispatch,
      lease,
    );
    return Response.json(decision);
  } finally {
    db.query("DELETE FROM turns WHERE thread=? AND dispatch=? AND lease=? AND decision IS NULL").run(
      thread,
      dispatch,
      lease,
    );
  }
}

export function finish(thread: string, dispatch: string, lease: unknown, outcome: unknown): Response {
  if (
    typeof lease !== "string" ||
    !["dispatched", "abandoned", "auth_failed", "rate_limited"].includes(String(outcome))
  )
    return Response.json({ error: "Invalid native receipt" }, { status: 400 });
  const db = ledger();
  return db
    .transaction(() => {
      const row = rowFor(db, thread, dispatch);
      if (!row?.decision || row.lease !== lease) return conflict();
      const decision = JSON.parse(row.decision) as Decision;
      if (decision.action !== "forward") return conflict();
      if (outcome === "dispatched" || outcome === "abandoned") {
        if (row.outcome && row.outcome !== outcome) return conflict();
        if (!row.outcome) {
          if (outcome === "dispatched" && decision.gateUnavailable)
            acknowledgeOutageDelivery(decision.request);
          // A finished receipt needs only the account for a later auth/limit report.
          const summary = JSON.stringify({ action: "forward", accountName: decision.accountName });
          db.query("UPDATE turns SET outcome=?, decision=? WHERE thread=? AND dispatch=?").run(
            outcome,
            summary,
            thread,
            dispatch,
          );
        }
      } else {
        if (row.outcome !== "dispatched" || (row.failure && row.failure !== outcome)) return conflict();
        if (!row.failure) {
          const account = listAccounts().find((a) => a.name === decision.accountName);
          if (!account) return conflict();
          if (outcome === "auth_failed") markAuthFailed(account);
          else markLimited(account);
          db.query("UPDATE turns SET failure=? WHERE thread=? AND dispatch=?").run(
            String(outcome),
            thread,
            dispatch,
          );
        }
      }
      return Response.json({ ok: true });
    })
    .immediate();
}
