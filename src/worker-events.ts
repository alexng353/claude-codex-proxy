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
 *
 * Nothing here touches the disk on the request thread (review r1, H1): a launch or a
 * close only queues its line, and one async append at a time drains the queue (the
 * write runs on libuv's pool, so a stalled disk holds one pool thread, never the event
 * loop). Past WORKER_EVENTS_MAX_QUEUE lines the newest are dropped and counted; the
 * count goes out as a `dropped` line. Past WORKER_EVENTS_MAX_BYTES the file moves to
 * worker-events.jsonl.1 (one generation kept). A line still queued is lost on a crash.
 */
import { existsSync, readFileSync } from "node:fs";
import { appendFile, rename, stat } from "node:fs/promises";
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
  | "dropped-answer" // Codex dropped its last answer: the request that showed it forked or replayed it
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
  /** false: a dropped-answer fork, whose session is never stored for a later resume. */
  storable?: false;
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

/**
 * The worker's turn was replayed on another account (review r1, M1). Logged apart from
 * the close: the first close wins, and a thrown run is often closed first by
 * process-exit or error before the proxy picks the next account.
 */
export type WorkerFailover = {
  kind: "failover";
  ts: number;
  worker: string;
  thread?: string;
  from: string;
  to: string;
};

/**
 * Why a dropped-answer request was replayed in full instead of forked (dropped-answer.ts).
 * The reasons up to and including "stale-park" before the read are static: decided before
 * the park was reserved, they keep it (bytes is null). Every other one retires it.
 */
export type DroppedAnswerReason =
  | "not-steer-only" // the new items hold more than steer messages (an echo, a tool output)
  | "fork-session-worker" // the worker was itself launched with --fork-session
  | "first-turn" // the dropped answer was the worker's first: no answer before it
  | "thread" // the kept or the dropped answer's park belongs to another chat, or to none
  | "stale-park" // the chat's newest park on any proxy copy is another session (before or after the read)
  | "source-closed" // the parked worker closed while its transcript was read
  | "account" // the request's account or the chat's pin (before and after the read) is not the worker's
  | "model"
  | "effort"
  | "instructions"
  | "agent-identity"
  | "tools" // the base tool registry
  | "reservation-failed" // retiring the park's stored session failed: no fork without it
  | "chat-claimed" // a turn of the chat, or a resume of the source, held a claim when the reservation was tried (any proxy copy)
  | "reservation-expired" // the read outlived the reservation's expiry: other copies may already ignore it
  | "client-aborted" // the client left during the read: nothing is launched
  | "fork-check-error" // the read or a check threw
  | "prev-prefix" // the history no longer extends the kept answer (a hash collision only)
  | "transcript-unreadable" // no transcript file, or reading it failed
  | "transcript-too-large" // over PROXY_DROPPED_ANSWER_MAX_BYTES: not read
  | "transcript-changed" // the file's size, inode or mtime moved while it was read
  | "transcript-partial" // the last line is cut short
  | "transcript-malformed" // a line is not JSON, a uuid repeats, or a StructuredOutput call has no text
  | "answer-ambiguous" // the kept answer's run showed two accepted StructuredOutput ids
  | "no-answer-id" // the stream showed no accepted StructuredOutput call for the kept answer
  | "no-raw-answer" // the kept answer was never recorded as the model wrote it
  | "checkpoint-missing" // the transcript has no checkpoint for the kept answer's id
  | "checkpoint-duplicate" // it has more than one
  | "checkpoint-text" // that checkpoint's text is not exactly the kept answer's
  | "checkpoint-not-earlier" // that checkpoint is the latest one
  | "checkpoint-ancestry" // its parent chain misses its own call entry, or leaves the file before an explicit null root
  | "checkpoint-crossed" // between the result and its own call the chain holds more than assistant entries (a later turn)
  | "fork-failed-failover" // the fork's account refused the turn: replayed in full on the next
  | "fork-failed-error" // the fork's run failed or its output was not structured: replayed in full once
  | "fork-failed-too-long"; // the fork's prompt was too long: replayed in full

/** Where an abandoned fork failed: its launch or prompt preparation (before any run), its
 * own run, a later step of its turn (a correction) on a healthy account, or a later step
 * that moved the request to another account. */
export type ForkFailedStage = "launch" | "run" | "correction" | "account";

/**
 * A request extended a parked worker's history without its last answer: Codex dropped
 * the answer because a steer arrived while the request ran (q proxy-steer-fork-resume).
 * One line per request for the chat's newest park: the fork, or the fallback to a full
 * replay and why; a fork or a fallback after the reservation retires that park. A fork
 * that later fails adds one fork-failed line with its stage. Count by request id.
 */
export type WorkerDroppedAnswer = {
  kind: "dropped-answer";
  ts: number;
  /** The parked worker, or the forked one on a fork-failed line. */
  worker: string;
  thread: string;
  /** The parked worker's session: the one forked or considered. */
  session: string;
  request: string;
  outcome: "fork" | "fallback";
  reason?: DroppedAnswerReason;
  /** The checkpoint forked at, or the one considered when a later check failed. */
  checkpoint?: string;
  /** The parked session's transcript size when the request was checked (0: no file;
   * null: decided before any read). */
  bytes: number | null;
  /** On a fork-failed line: where the fork failed. */
  stage?: ForkFailedStage;
};

export type WorkerEvent = WorkerLaunch | WorkerClose | WorkerFailover | WorkerDroppedAnswer;

const numberEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const maxQueue = () => numberEnv("WORKER_EVENTS_MAX_QUEUE", 10_000);
const maxBytes = () => numberEnv("WORKER_EVENTS_MAX_BYTES", 16 * 1024 * 1024);

/** Lines waiting, each with the file it was meant for when it was recorded. */
let queue: Array<{ path: string; line: string }> = [];
let dropped: { path: string; count: number } | undefined;
let writing: Promise<void> | undefined;

/** Test seam: replaces the append (a blocked disk is a promise that never settles). */
export const workerEventsTestHooks: { write?: (path: string, data: string) => Promise<void> } = {};

/** Telemetry only: queues the line and returns; never blocks, never throws. */
export function recordWorkerEvent(event: WorkerEvent): void {
  try {
    const path = workerEventsPath();
    if (queue.length >= maxQueue()) {
      dropped = { path, count: (dropped?.count ?? 0) + 1 };
      return;
    }
    queue.push({ path, line: `${JSON.stringify(event)}\n` });
    writing ??= drain();
  } catch (error) {
    console.error("Unable to queue a worker event:", (error as Error).message);
  }
}

async function drain(): Promise<void> {
  // Start after the caller returns: nothing below runs on its stack.
  await Promise.resolve();
  try {
    while (queue.length || dropped) {
      const batch = queue;
      queue = [];
      const byPath = new Map<string, string>();
      for (const { path, line } of batch) byPath.set(path, (byPath.get(path) ?? "") + line);
      if (dropped) {
        const line = `${JSON.stringify({ kind: "dropped", ts: Date.now(), count: dropped.count })}\n`;
        byPath.set(dropped.path, (byPath.get(dropped.path) ?? "") + line);
        dropped = undefined;
      }
      for (const [path, data] of byPath) {
        try {
          await rotateIfLarge(path);
          await (workerEventsTestHooks.write ?? ((file, text) => appendFile(file, text, { mode: 0o600 })))(path, data);
        } catch (error) {
          console.error("Unable to record worker events:", (error as NodeJS.ErrnoException).code ?? "unknown error");
        }
      }
    }
  } finally {
    writing = undefined;
    if (queue.length || dropped) writing = drain();
  }
}

async function rotateIfLarge(path: string): Promise<void> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return;
  }
  if (size >= maxBytes()) await rename(path, `${path}.1`);
}

/** Waits until every queued line is written, up to `timeoutMs`. True when it got there. */
export async function flushWorkerEvents(timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (writing) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([writing, new Promise((resolve) => (timer = setTimeout(resolve, left)))]);
    clearTimeout(timer);
  }
  return true;
}

/** The events of `directory` (rotated file first) with `since <= ts < until`. Report only. */
export function readWorkerEvents(directory: string, since: number, until: number): WorkerEvent[] {
  const events: WorkerEvent[] = [];
  const path = join(directory, "worker-events.jsonl");
  for (const file of [`${path}.1`, path]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const event = JSON.parse(line) as WorkerEvent;
        if (typeof event.ts === "number" && event.ts >= since && event.ts < until && event.kind !== ("dropped" as never))
          events.push(event);
      } catch {}
    }
  }
  return events;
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
  const causes = new Map<string, Array<WorkerClose | WorkerFailover>>();
  for (const event of events) {
    if (event.kind === "launch") launches.set(event.worker, event);
    else if ((event.kind === "close" || event.kind === "failover") && event.thread) {
      const list = causes.get(event.thread);
      if (list) list.push(event);
      else causes.set(event.thread, [event]);
    }
  }
  for (const list of causes.values()) list.sort((a, b) => a.ts - b.ts);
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
    const launch = launches.get(turn.worker);
    if ((launch?.parallel ?? 0) > 0) reason = "parallel";
    else {
      // Only what happened before this worker launched can explain it (a close after the
      // launch is the old worker expiring beside it). Usage stamps a turn when it ends.
      const bound = launch?.ts ?? turn.ts;
      const chat = (causes.get(turn.thread) ?? []).filter((cause) => cause.ts <= bound);
      // An account replay since the chat's last request wins: whatever closed the old
      // worker (process-exit, error), the new one exists because the account was switched.
      if (chat.some((cause) => cause.kind === "failover" && cause.ts >= previous.ts)) reason = "failover";
      else {
        const closes = chat.filter((cause): cause is WorkerClose => cause.kind === "close");
        const close = closes.find((entry) => entry.worker === previous.worker) ?? closes.at(-1);
        if (close) reason = close.reason;
      }
    }
    const bucket = (result.byReason[reason] ??= { cold: 0, usd: 0 });
    bucket.cold++;
    bucket.usd += turn.costUsd;
  }
  return result;
}
