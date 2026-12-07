/**
 * Keeps Bubble's prompt cache warm through idle gaps (q bubble-keepwarm, Dec 7).
 *
 * Measured over the 7 days to Dec 7: 19 of Bubble's 31 gaps over an hour ended in a
 * cold start ($26.95 list). The cause is not only the 1 h cache TTL. A parked worker
 * closes after CLAUDE_SESSION_IDLE_MS (55 min), so the next turn starts a new
 * process that re-flattens the whole history: a different prefix, cold even when
 * the cache is still warm. So keepwarm does two things for Bubble's current engine
 * only:
 *
 * 1. It holds Bubble's parked worker past its idle expiry and LRU eviction, for at
 *    most 12 h after the last real turn, so the next real turn reuses the same
 *    process and sends the same prefix.
 * 2. Every 50 min of idle it pings: a fork of the worker's session, the same way a
 *    composer prediction forks it (`--fork-session --no-session-persistence`, the
 *    worker's own args, effort, thinking and account), with the output capped by
 *    CLAUDE_CODE_MAX_OUTPUT_TOKENS. Reading the cached prefix refreshes its 1 h TTL.
 *
 * The ping never goes through the HTTP path: no usage row (so account caps don't
 * see it either), no hygiene gate or promise check, no pin change, no transcript.
 * Codex and Today never see it. Each ping, skip and the next real turn are logged
 * to keepwarm.jsonl in the state directory.
 *
 * Circuit breaker: the fork builds its own system prompt at spawn, which can differ
 * from the worker's. A ping that writes more cache than it reads missed the prefix:
 * the streak stops. Two failed pings in a row (across streaks) write the kill-switch
 * file, which turns keepwarm off until someone removes it.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";
import { accountEnv, isOverWeeklyCap, isUnavailable, pickAccount, type Account } from "./accounts";
import { STRIPPED_ENV, withThinkingEnv } from "./claude-env";
import { BUBBLE } from "./hygiene-bubble";
import { answerCheckpoint, forkArgs } from "./prediction-fork";
import { stateDir, threadPin } from "./sessions";
import { currentEngine } from "./today-threads";

export const KEEPWARM_PROMPT =
  "<keepwarm/>\nThis message is from the proxy, not from Alex, and no one reads the answer. Reply with nothing.";

const numberEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
/** Idle time before a ping, and between pings: under the cache's 1 h TTL. */
const pingAfterMs = () => numberEnv("KEEPWARM_IDLE_MS", 50 * 60_000);
/** No ping, and no hold, this long after the last real turn. */
const stopAfterMs = () => numberEnv("KEEPWARM_STOP_MS", 12 * 3_600_000);
const dailyUsd = () => numberEnv("KEEPWARM_DAILY_USD", 5);
/** The smallest output Claude Code accepts; 1 is unverified against the live API. */
const maxOutputTokens = () => process.env.KEEPWARM_MAX_OUTPUT_TOKENS ?? "1";
const PING_TIMEOUT_MS = 120_000;
/** Two failed pings in a row turn keepwarm off. */
const BREAKER_FAILURES = 2;

/** The Today chat whose current engine is kept warm: Bubble unless overridden. */
const todayThread = () => process.env.KEEPWARM_TODAY_THREAD ?? BUBBLE;
export const killSwitchPath = () => join(stateDir(), "keepwarm-off");
export const keepwarmLogPath = () => join(stateDir(), "keepwarm.jsonl");
const enabled = () => process.env.KEEPWARM !== "off" && !existsSync(killSwitchPath());

/** What keepwarm needs of a parked ClaudeWorker. */
export type KeepwarmWorker = {
  readonly sessionId: string;
  isClosed(): boolean;
  /** The account's credentials changed since spawn (claimWorker closes such a worker). */
  authChanged(): boolean;
  close(): void;
};

/** A worker parked for `threadId` (an engine id). */
export type KeepwarmPark = {
  threadId: string;
  worker: KeepwarmWorker;
  bin: string;
  args: readonly string[];
  effort?: string;
  account: Account;
  /** The answer as the transcript holds it; undefined when it has no entry. */
  checkpointText?: string;
  /** True when the park ended in tool calls: not a turn Alex replies to. */
  toolCalls: boolean;
  /** The turn's cache tokens, for the next-turn line. */
  cacheRead: number;
  cacheWrite: number;
};

type Streak = KeepwarmPark & { parkedAt: number; lastPingAt?: number; pings: number; held: boolean; busy: boolean };

let streak: Streak | undefined;
/** The keepwarm thread's last park, for the gap of its next real turn. */
let lastPark: { threadId: string; at: number; pings: number; worker: KeepwarmWorker } | undefined;
let pendingTurn: { threadId: string; gapMs: number; pings: number; reused: boolean } | undefined;
let failures = 0;
let lastSkip: string | undefined;
let running: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
let spent: { day: string; usd: number } | undefined;
let engineCache: { at: number; engine: string | null } | undefined;
/** Set by a drain: no new ping starts, and a running one is cut, not counted. */
let stopped = false;
const ENGINE_CACHE_MS = 60_000;

function log(entry: Record<string, unknown>): void {
  try {
    appendFileSync(keepwarmLogPath(), `${JSON.stringify({ ts: Date.now(), ...entry })}\n`);
  } catch (error) {
    console.error("keepwarm: unable to log:", (error as Error).message);
  }
}

/** The keepwarm chat's current engine at park time, cached a minute; null when unknown. */
function cachedEngine(now: number): string | null {
  if (engineCache && now - engineCache.at < ENGINE_CACHE_MS) return engineCache.engine;
  let engine: string | null;
  try {
    engine = currentEngine(todayThread());
  } catch {
    engine = null;
  }
  engineCache = { at: now, engine };
  return engine;
}

function end(reason: string, closeWorker = false): void {
  const current = streak;
  if (!current) return;
  current.held = false;
  streak = undefined;
  lastSkip = undefined;
  log({ kind: "stop", reason, engine: current.threadId, pings: current.pings });
  if (closeWorker) current.worker.close();
}

function skip(reason: string): string {
  if (lastSkip !== reason) log({ kind: "skip", reason, engine: streak?.threadId });
  lastSkip = reason;
  return `skipped:${reason}`;
}

function dayKey(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** List dollars spent on pings today, read back from the log after a restart. */
function spentToday(now: number): number {
  const day = dayKey(now);
  if (spent?.day === day) return spent.usd;
  let usd = 0;
  try {
    for (const line of readFileSync(keepwarmLogPath(), "utf8").split("\n")) {
      if (!line.includes('"kind":"ping"')) continue;
      try {
        const entry = JSON.parse(line);
        if (dayKey(entry.ts) === day && typeof entry.cost_usd === "number") usd += entry.cost_usd;
      } catch {}
    }
  } catch {}
  spent = { day, usd };
  return usd;
}

/** A worker started a real turn. Ends any streak on it; remembers the gap for the turn's park. */
export function noteKeepwarmTurnStart(threadId: string | undefined, worker: KeepwarmWorker, now = Date.now()): void {
  if (streak && streak.worker === worker) end("real-turn");
  if (!threadId || lastPark?.threadId !== threadId) return;
  pendingTurn = { threadId, gapMs: now - lastPark.at, pings: lastPark.pings, reused: lastPark.worker === worker };
  lastPark = undefined;
}

/** A worker parked. Logs the real turn after a gap, then starts a streak for the keepwarm engine. */
export function noteKeepwarmPark(park: KeepwarmPark, now = Date.now()): void {
  if (pendingTurn?.threadId === park.threadId) {
    const turn = pendingTurn;
    pendingTurn = undefined;
    if (turn.gapMs >= pingAfterMs())
      log({
        kind: "turn",
        engine: park.threadId,
        gap_ms: turn.gapMs,
        pings: turn.pings,
        worker_reused: turn.reused,
        cache_read: park.cacheRead,
        cache_write: park.cacheWrite,
        hit: park.cacheRead >= park.cacheWrite,
        would_have_been_cold: turn.gapMs > 3_600_000,
      });
  }
  if (streak?.threadId === park.threadId || streak?.worker === park.worker) end("re-parked");
  if (!enabled() || cachedEngine(now) !== park.threadId) return;
  lastPark = { threadId: park.threadId, at: now, pings: 0, worker: park.worker };
  if (park.toolCalls) return;
  streak = { ...park, parkedAt: now, pings: 0, held: true, busy: false };
  lastSkip = undefined;
}

/** Whether keepwarm holds `worker` open past its idle expiry and LRU eviction. */
export function keepwarmHolds(worker: KeepwarmWorker, now = Date.now()): boolean {
  return !!streak && streak.held && streak.worker === worker && now - streak.parkedAt < stopAfterMs();
}

/** One check; the timer runs it every minute. Returns what it did (tests read it). */
export async function tickKeepwarm(now = Date.now()): Promise<string> {
  const current = streak;
  if (stopped || !current || !current.held || current.busy) return "none";
  if (current.worker.isClosed()) return end("worker-closed"), "stopped:worker-closed";
  if (now - current.parkedAt >= stopAfterMs()) return end("12h"), "stopped:12h";
  if (!enabled()) return end("disabled"), "stopped:disabled";
  // As claimWorker would: a worker on a limited or re-authed account is closed.
  if (current.worker.authChanged() || isUnavailable(current.account, now) || isOverWeeklyCap(current.account, now))
    return end("account-unavailable", true), "stopped:account-unavailable";
  if (now < (current.lastPingAt ?? current.parkedAt) + pingAfterMs()) return "none";
  let engine: string | null;
  try {
    engine = currentEngine(todayThread());
  } catch {
    return skip("today-unreadable");
  }
  if (engine !== current.threadId) return end("engine-changed"), "stopped:engine-changed";
  let pinned: string | undefined;
  try {
    pinned = threadPin(current.threadId)?.account;
  } catch {
    return skip("pin-unreadable");
  }
  if (pinned && pinned !== current.account.name) return end("pin-moved"), "stopped:pin-moved";
  if (!pickAccount(now, { record: false })) return skip("outage");
  if (spentToday(now) >= dailyUsd()) return skip("daily-cap");
  if (current.checkpointText === undefined) return end("no-checkpoint"), "stopped:no-checkpoint";
  current.busy = true;
  try {
    const checkpoint = await answerCheckpoint(current.worker.sessionId, current.checkpointText);
    // The read awaited: a real turn may have claimed the worker since.
    if (streak !== current || !current.held) return "none";
    if (!checkpoint) return end("no-checkpoint"), "stopped:no-checkpoint";
    const started = Date.now();
    const result = await runPing(current, checkpoint);
    if (stopped) {
      log({ kind: "ping", engine: current.threadId, outcome: "cancelled", reason: "shutdown" });
      return "cancelled";
    }
    const usd = result.costUsd ?? 0;
    spentToday(now);
    if (spent) spent.usd += usd;
    const outcome = !result.usage ? "failed" : result.usage.cacheWrite > result.usage.cacheRead ? "miss" : "ok";
    log({
      kind: "ping",
      engine: current.threadId,
      session: current.worker.sessionId,
      account: current.account.name,
      idle_ms: now - current.parkedAt,
      outcome,
      reason: result.reason,
      is_error: result.isError,
      subtype: result.subtype,
      input: result.usage?.input,
      cache_read: result.usage?.cacheRead,
      cache_write: result.usage?.cacheWrite,
      output: result.usage?.output,
      cost_usd: result.costUsd,
      duration_ms: Date.now() - started,
    });
    if (outcome === "ok") {
      failures = 0;
      current.lastPingAt = now;
      current.pings++;
      if (lastPark?.worker === current.worker) lastPark.pings = current.pings;
      return "pinged";
    }
    failures++;
    if (streak === current) end(outcome === "miss" ? "prefix-miss" : "ping-failed");
    if (failures >= BREAKER_FAILURES) {
      const reason = `${failures} failed pings in a row, last: ${outcome}`;
      try {
        writeFileSync(killSwitchPath(), `${reason}\n`);
      } catch {}
      log({ kind: "disabled", reason });
    }
    return outcome;
  } finally {
    current.busy = false;
  }
}

type PingResult = {
  usage?: { input: number; cacheRead: number; cacheWrite: number; output: number };
  costUsd?: number;
  isError?: boolean;
  subtype?: string;
  reason?: string;
};

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

async function runPing(source: Streak, checkpoint: string): Promise<PingResult> {
  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    const { CLAUDE_CODE_EFFORT_LEVEL: _effort, ...inherited } = process.env;
    const env: Record<string, string | undefined> = { ...inherited };
    for (const key of STRIPPED_ENV) delete env[key];
    // The worker's own effort and thinking: changing either can change the cached prefix.
    child = Bun.spawn([source.bin, ...forkArgs(source.args, source.worker.sessionId, checkpoint)], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      cwd: process.env.CLAUDE_CWD || process.cwd(),
      env: {
        ...withThinkingEnv(env, source.effort),
        ...accountEnv(source.account),
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: maxOutputTokens(),
      },
    });
  } catch {
    return { reason: "spawn" };
  }
  running = child;
  try {
    setPriority(child.pid, 10);
  } catch {}
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child.stdin.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: KEEPWARM_PROMPT }] } })}\n`,
    );
    child.stdin.flush();
    const timeout = new Promise<PingResult>((resolve) => {
      timer = setTimeout(() => resolve({ reason: "timed out" }), PING_TIMEOUT_MS);
    });
    return await Promise.race([readPing(child), timeout]);
  } catch {
    return { reason: "io" };
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await child.exited;
    if (running === child) running = undefined;
  }
}

async function readPing(child: Bun.Subprocess<"pipe", "pipe", "ignore">): Promise<PingResult> {
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  for await (const chunk of child.stdout) {
    bytes += chunk.byteLength;
    if (bytes > 1_000_000) return { reason: "oversized output" };
    buffer += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type !== "result") continue;
      const raw = event.usage as Record<string, unknown> | undefined;
      // A capped output usually ends the query in an error result; its usage still
      // says whether the prefix was read.
      return {
        usage: raw
          ? {
              input: count(raw.input_tokens),
              cacheRead: count(raw.cache_read_input_tokens),
              cacheWrite: count(raw.cache_creation_input_tokens),
              output: count(raw.output_tokens),
            }
          : undefined,
        costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : undefined,
        isError: event.is_error === true,
        subtype: typeof event.subtype === "string" ? event.subtype : undefined,
        reason: raw ? undefined : "no usage",
      };
    }
  }
  return { reason: "exited" };
}

/** Checks every minute until the returned stop runs; stopping kills a running ping and drops any hold. */
export function startKeepwarm(intervalMs = 60_000): () => void {
  const timer = setInterval(() => void tickKeepwarm().catch((error) => console.error("keepwarm:", error)), intervalMs);
  timer.unref?.();
  return () => stopKeepwarm(timer);
}

/** Drain or shutdown: no more pings, no more holds, and no ping outlives the slot. */
export function stopKeepwarm(timer?: ReturnType<typeof setInterval>): void {
  if (timer) clearInterval(timer);
  stopped = true;
  end("shutdown");
  try {
    running?.kill("SIGKILL");
  } catch {}
}

/** Test seam: forget all state, kill a running ping. */
export function resetKeepwarm(): void {
  try {
    running?.kill("SIGKILL");
  } catch {}
  streak = undefined;
  lastPark = undefined;
  pendingTurn = undefined;
  failures = 0;
  lastSkip = undefined;
  spent = undefined;
  engineCache = undefined;
  stopped = false;
}

/** Test seam: the running ping's pid, if any. */
export const keepwarmPingPid = () => running?.pid;
