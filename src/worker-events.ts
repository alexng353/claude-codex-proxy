/**
 * Why Claude workers start and close (q proxy-worker-prefix-preserve, step 1).
 *
 * The Dec 7 count: 514 of 756 cold requests in 7 days were a new worker on a chat
 * that had a request less than an hour before. Usage rows can't tell why the old
 * worker went away (idle expiry, eviction, an account switch, an error, a proxy
 * restart) or whether the new one ran beside it. Each launch and close is one line
 * in worker-events.jsonl in the state directory, which both handoff slots share,
 * so a close in the old slot pairs with a launch in the new one. Kept out of
 * usage.sqlite: its schema and import stay as they are.
 *
 * coldRecreates() reads these lines with usage turns for the before/after report
 * (scripts/worker-cold-report.ts).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./sessions";

export type CloseReason =
  | "idle-expiry" // parked longer than CLAUDE_SESSION_IDLE_MS
  | "evicted" // over CLAUDE_MAX_IDLE_WORKERS
  | "auth-changed" // the account's credentials changed since spawn
  | "account-unavailable" // limited, or its auth failed
  | "failover" // the account refused the turn; another account replays it
  | "prompt-too-long" // replayed shorter on a new worker
  | "error" // the run failed
  | "timeout" // CLAUDE_TIMEOUT_MS
  | "correction-failed" // never gave an acceptable answer
  | "compacted" // the history it holds was replaced
  | "shutdown" // drain or handoff: the proxy restarts
  | "process-exit"; // the CLI exited by itself

export const workerEventsPath = () => join(stateDir(), "worker-events.jsonl");

export type WorkerLaunch = {
  kind: "launch";
  ts: number;
  worker: string;
  thread?: string;
  session: string;
  resumed_from?: string;
  account: string;
  model: string;
  /** Other workers of this chat running a turn right now (subagents, concurrent requests). */
  parallel: number;
};

export type WorkerClose = {
  kind: "close";
  ts: number;
  worker: string;
  thread?: string;
  session: string;
  account: string;
  reason: CloseReason;
  /** Time since the worker parked; null when it closed mid-turn. */
  idle_ms: number | null;
  turns: number;
  age_ms: number;
};

export type WorkerEvent = WorkerLaunch | WorkerClose;

/** Telemetry only: a failed write is logged, never thrown. */
export function recordWorkerEvent(event: WorkerEvent): void {
  try {
    appendFileSync(workerEventsPath(), `${JSON.stringify(event)}\n`, { mode: 0o600 });
  } catch (error) {
    console.error("Unable to record a worker event:", (error as NodeJS.ErrnoException).code ?? "unknown error");
  }
}

/** A usage turn, as the report reads it from usage.sqlite. */
export type UsageTurn = {
  ts: number;
  thread: string | null;
  worker: string;
  workerTurn: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
};

export type ColdRecreates = {
  /** First requests of a new worker less than `withinMs` after the chat's last request. */
  recreates: number;
  cold: number;
  coldUsd: number;
  /** Cold recreates by why the chat's previous worker closed ("parallel" when one still ran;
   * "unknown" when no close was logged). */
  byReason: Record<string, { cold: number; usd: number }>;
};

/** Cold the way the Dec 7 count measured it: a large write that reads less than it writes. */
export const isCold = (turn: Pick<UsageTurn, "cacheRead" | "cacheWrite">) =>
  turn.cacheWrite > 20_000 && turn.cacheRead < turn.cacheWrite;

/** Turns before `fromTs` only supply each chat's previous request; they are not counted. */
export function coldRecreates(
  turns: UsageTurn[],
  events: WorkerEvent[],
  withinMs = 3_600_000,
  fromTs = -Infinity,
): ColdRecreates {
  const launches = new Map<string, WorkerLaunch>();
  const closes = new Map<string, WorkerClose[]>();
  for (const event of events) {
    if (event.kind === "launch") launches.set(event.worker, event);
    else if (event.thread) closes.set(event.thread, [...(closes.get(event.thread) ?? []), event]);
  }
  const result: ColdRecreates = { recreates: 0, cold: 0, coldUsd: 0, byReason: {} };
  const last = new Map<string, UsageTurn>();
  for (const turn of [...turns].sort((a, b) => a.ts - b.ts)) {
    if (!turn.thread) continue;
    const previous = last.get(turn.thread);
    last.set(turn.thread, turn);
    if (turn.ts < fromTs || !previous || previous.worker === turn.worker || turn.workerTurn !== 1) continue;
    if (turn.ts - previous.ts >= withinMs) continue;
    result.recreates++;
    if (!isCold(turn)) continue;
    result.cold++;
    result.coldUsd += turn.costUsd;
    let reason = "unknown";
    if ((launches.get(turn.worker)?.parallel ?? 0) > 0) reason = "parallel";
    else {
      // The previous worker's close, else the chat's latest close before this turn.
      const chat = (closes.get(turn.thread) ?? []).filter((close) => close.ts <= turn.ts);
      const close = chat.find((entry) => entry.worker === previous.worker) ?? chat.at(-1);
      if (close) reason = close.reason;
    }
    const bucket = (result.byReason[reason] ??= { cold: 0, usd: 0 });
    bucket.cold++;
    bucket.usd += turn.costUsd;
  }
  return result;
}
