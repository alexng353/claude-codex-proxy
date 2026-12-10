/**
 * The Codex spawn cap (q spawn-agent-codex-cap; Alex, Dec 1): no new Codex workers
 * or gpt/OpenAI reviewers while Codex weekly use is at or over its cap: 80%, rising
 * to 95% over the last 24 h before the weekly reset (Alex, Dec 9), so allowance
 * about to expire gets used.
 *
 * Today's daemon already refuses an agent's Codex create_thread at the cap
 * (codex-cap-guard, today e2c8ee30). A Claude turn can still start a Codex
 * sub-agent with Codex's own multi_agent `spawn_agent` tool and a gpt-* or codex*
 * model; that call goes from this proxy straight to Codex, and the daemon never
 * sees it. So the proxy answers such a call locally: claude.ts sends the refusal
 * back to the same Claude worker as a <tool_error> correction (like an unknown tool
 * name), and nothing of that answer reaches Codex. A spawn with no model or any
 * other model passes unchanged, and no other tool call reads usage at all.
 *
 * Usage comes from the daemon (`today-daemon read-usage`, the read_usage tool):
 * the proxy's own /accounts meters cover Claude accounts only, and the daemon is
 * where Codex weekly use is read, the same report its own cap decides on. Its
 * staleness rules are the daemon's (model_policy.rs codex_weekly, 30 min). A read
 * is kept a minute (a failed one 10 s); stale or unreadable usage counts as over
 * the cap, so a gpt/codex spawn is refused then too (fail closed).
 *
 * Each refusal logs one `codexSpawnRefused` line; every CODEX_CAP_HEARTBEAT_MS
 * (10 min) one `codexCapHeartbeat` line gives Codex weekly %, the cap in force, and
 * the agent Codex starts and refusals since the previous line.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { repairToolArguments } from "./args-json";
import { STRIPPED_ENV } from "./claude-env";
import { requestTools, toolDescriptors } from "./request";
import type { ResponsesRequest } from "./types";

/** The daemon's CODEX_WEEKLY_CAP (model_policy.rs): Alex's Dec 1 cap, until a day before the reset. */
export const CODEX_WEEKLY_CAP = 80;
/** The daemon's CODEX_WEEKLY_CAP_AT_RESET: what the cap rises to by the reset. */
const CODEX_WEEKLY_CAP_AT_RESET = 95;
/** The daemon's CODEX_CAP_RISE_MS: how long before the reset the cap starts to rise. */
const CODEX_CAP_RISE_MS = 24 * 60 * 60_000;
/** The daemon's MAX_USAGE_AGE_MS: an older report is stale. */
const MAX_USAGE_AGE_MS = 30 * 60_000;
/** A Claude account under this much weekly headroom is not suggested (daemon MIN_WEEKLY_HEADROOM). */
const MIN_WEEKLY_HEADROOM = 10;
const READ_TTL_MS = 60_000;
const FAILED_READ_TTL_MS = 10_000;
const READ_TIMEOUT_MS = 5_000;
const HEARTBEAT_MS = 10 * 60_000;

const CODEX_MODEL = /^(gpt-|codex)/i;

export type UsageWindow = { label: string; used_percent?: number | null; resets_at_ms?: number | null };
/** One account in the daemon's read_usage report (today_proto::UsageAccount). */
export type UsageAccount = {
  provider: string;
  key: string;
  name?: string;
  windows: UsageWindow[];
  observed_at_ms?: number | null;
  note?: string | null;
  failed?: boolean;
};
export type UsageReading = { accounts: UsageAccount[]; error?: undefined } | { accounts?: undefined; error: string };

type Weekly =
  | { ok: true; used: number; reset?: number }
  | { ok: false; reason: "stale" | "unreadable"; why: string };

export type Refusal = { reason: "over_cap" | "stale" | "unreadable"; percent?: number; text: string };

const round = (value: number) => Math.round(value * 10) / 10;

/** 15h12m, 2d2h, 31m: the daemon's resets_in format. */
function duration(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes % 60}m`;
  return `${minutes % 60}m`;
}

const weekWindow = (account: UsageAccount) => {
  const week = account.windows?.find((window) => window.label === "week");
  const used = week?.used_percent;
  return typeof used === "number" && Number.isFinite(used) && used >= 0
    ? { used, reset: typeof week!.resets_at_ms === "number" ? week!.resets_at_ms : undefined }
    : undefined;
};

/** Why a report is too old to trust, or undefined when it is live. */
function staleness(account: UsageAccount, now: number): string | undefined {
  const note = account.note ?? "";
  if (note.includes("stale")) return note;
  const at = account.observed_at_ms;
  if (typeof at !== "number") return "no observation time";
  if (at > now) return "observed in the future";
  if (now - at > MAX_USAGE_AGE_MS) return `observed ${duration(now - at)} ago`;
  return undefined;
}

/** Codex's weekly use and reset when its report is live and readable; else why not. */
function codexWeekly(reading: UsageReading, now: number): Weekly {
  if (reading.error !== undefined) return { ok: false, reason: "unreadable", why: reading.error };
  const account = reading.accounts.find((a) => a.provider === "codex");
  if (!account) return { ok: false, reason: "unreadable", why: "no Codex usage report" };
  const note = account.note ?? "";
  if (/auth failed|sign-in failed|limited/.test(note)) return { ok: false, reason: "unreadable", why: `Codex ${note}` };
  if (account.failed) return { ok: false, reason: "unreadable", why: "read failed" };
  const stale = staleness(account, now);
  if (stale) return { ok: false, reason: "stale", why: stale };
  const week = weekWindow(account);
  if (!week) return { ok: false, reason: "unreadable", why: "no weekly window" };
  if (week.reset !== undefined && week.reset <= now)
    return { ok: false, reason: "stale", why: `its window reset at ${new Date(week.reset).toISOString()}` };
  return { ok: true, used: week.used, reset: week.reset };
}

/**
 * The cap in force now. The daemon's codex_weekly_cap is the same expression; change
 * both. Only a live report with a reset still ahead can raise it above CODEX_WEEKLY_CAP.
 */
function weeklyCap(weekly: Weekly, now: number): number {
  if (!weekly.ok || weekly.reset === undefined || weekly.reset <= now) return CODEX_WEEKLY_CAP;
  const left = Math.min((weekly.reset - now) / CODEX_CAP_RISE_MS, 1);
  return CODEX_WEEKLY_CAP_AT_RESET - (CODEX_WEEKLY_CAP_AT_RESET - CODEX_WEEKLY_CAP) * left;
}

/** Live Claude accounts with weekly headroom, least used first: "claude-work 32%, claude-default 49% used". */
function claudeHeadroom(reading: UsageReading, now: number): string {
  if (!reading.accounts) return "Claude accounts not read";
  const live = reading.accounts
    .filter((a) => a.provider === "claude" && !a.failed && !staleness(a, now))
    .map((a) => ({ key: a.key, used: weekWindow(a)?.used }))
    .filter((a): a is { key: string; used: number } => a.used !== undefined && a.used <= 100 - MIN_WEEKLY_HEADROOM)
    .sort((a, b) => a.used - b.used);
  if (live.length === 0) return "no Claude account has weekly headroom";
  return `${live.map((a) => `claude-${a.key} ${round(a.used)}%`).join(", ")} used`;
}

/** A model name Codex runs: gpt-* or codex*, any case. */
export function isCodexModel(model: unknown): model is string {
  return typeof model === "string" && CODEX_MODEL.test(model.trim());
}

/** Why a spawn of `model` is refused now, or undefined when it may go. */
export function spawnRefusal(model: string, reading: UsageReading, now: number): Refusal | undefined {
  if (!isCodexModel(model)) return undefined;
  const weekly = codexWeekly(reading, now);
  const cap = weeklyCap(weekly, now);
  if (weekly.ok && weekly.used < cap) return undefined;
  const why = weekly.ok
    ? `Codex weekly is ${round(weekly.used)}% (cap ${round(cap)}%), ${weekly.reset === undefined ? "reset unknown" : `resets in ${duration(weekly.reset - now)}`}`
    : `Codex weekly usage is ${weekly.reason} (${weekly.why}), which counts as over the ${round(cap)}% cap`;
  const text = `spawn_agent refused for model ${model}: ${why}; name a claude-* model (${claudeHeadroom(reading, now)}) or omit model.`;
  return weekly.ok ? { reason: "over_cap", percent: round(weekly.used), text } : { reason: weekly.reason, text };
}

// ---- reading usage ----

type Reader = () => Promise<UsageAccount[]>;
let clock: () => number = Date.now;
let customReader: Reader | undefined;
const cache = new Map<string, { at: number; reading: UsageReading }>();
const inflight = new Map<string, Promise<UsageReading>>();

const daemonBin = () => process.env.TODAY_DAEMON_BIN ?? join(homedir(), ".local/bin/today-daemon");
const daemonSocket = () => process.env.TODAY_DAEMON_SOCKET ?? `/run/user/${process.getuid?.() ?? 1000}/today/daemon.sock`;

/** `today-daemon read-usage`: the daemon's read_usage tool, as the CLI any chat can run. */
async function readDaemonUsage(): Promise<UsageAccount[]> {
  const { CODEX_THREAD_ID: _thread, ...env } = process.env;
  for (const key of STRIPPED_ENV) delete env[key];
  const child = Bun.spawn([daemonBin(), "read-usage", "--socket", daemonSocket(), "{}"], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), READ_TIMEOUT_MS);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) {
      const detail = stderr.trim().split("\n")[0]?.slice(0, 200);
      throw new Error(`today-daemon read-usage exited ${code}${detail ? `: ${detail}` : ""}`);
    }
    const accounts = (JSON.parse(stdout) as { accounts?: unknown }).accounts;
    if (!Array.isArray(accounts)) throw new Error("today-daemon read-usage gave no accounts");
    return accounts as UsageAccount[];
  } finally {
    clearTimeout(timer);
  }
}

/** The daemon's usage, read at most once a minute per daemon (a failed read: 10 s). */
export async function readCodexUsage(): Promise<UsageReading> {
  const key = customReader ? "custom" : `${daemonBin()}\0${daemonSocket()}`;
  const kept = cache.get(key);
  if (kept && clock() - kept.at < (kept.reading.error === undefined ? READ_TTL_MS : FAILED_READ_TTL_MS)) return kept.reading;
  const pending = inflight.get(key);
  if (pending) return pending;
  const read = (async (): Promise<UsageReading> => {
    let reading: UsageReading;
    try {
      reading = { accounts: await (customReader ?? readDaemonUsage)() };
    } catch (cause) {
      reading = { error: cause instanceof Error ? cause.message : String(cause) };
    }
    cache.set(key, { at: clock(), reading });
    return reading;
  })().finally(() => inflight.delete(key));
  inflight.set(key, read);
  return read;
}

// ---- the guard ----

type Call = { name: string; arguments: string };

const counters = { starts: 0, refusals: 0, since: Date.now() };

function isSpawnAgent(request: ResponsesRequest, name: string): boolean {
  const descriptor = toolDescriptors(requestTools(request)).find((tool) => tool.proxyName === name);
  if (descriptor) return descriptor.name === "spawn_agent" && descriptor.type === "function";
  return name.slice(name.lastIndexOf(".") + 1) === "spawn_agent";
}

/** The `model` a spawn_agent call names, or undefined. */
function spawnModel(call: Call, threadId?: string): unknown {
  try {
    // The repair responses.ts applies, so the guard reads what Codex would run; silent,
    // because responses.ts logs it for the call it emits.
    const args = JSON.parse(repairToolArguments(call.arguments, { tool: call.name, threadId, silent: true }));
    return args && typeof args === "object" ? (args as { model?: unknown }).model : undefined;
  } catch {
    return undefined;
  }
}

const codexSpawns = (request: ResponsesRequest, calls: readonly Call[], threadId?: string) =>
  calls.flatMap((call) => {
    if (!isSpawnAgent(request, call.name)) return [];
    const model = spawnModel(call, threadId);
    return isCodexModel(model) ? [{ call, model }] : [];
  });

/**
 * The correction for an answer that spawns a gpt/codex sub-agent over the cap, or
 * undefined when it may go out. Usage is read only when such a spawn is present.
 */
export async function codexSpawnCorrection(
  request: ResponsesRequest,
  calls: readonly Call[],
  threadId?: string,
): Promise<{ message: string; failure: string } | undefined> {
  const spawns = codexSpawns(request, calls, threadId);
  if (spawns.length === 0) return undefined;
  const reading = await readCodexUsage();
  const now = clock();
  const weekly = codexWeekly(reading, now);
  const texts: string[] = [];
  for (const { call, model } of spawns) {
    const refusal = spawnRefusal(model, reading, now);
    if (!refusal) continue;
    counters.refusals++;
    texts.push(refusal.text);
    console.log(
      JSON.stringify({
        codexSpawnRefused: {
          threadId,
          tool: call.name,
          model,
          reason: refusal.reason,
          codexWeeklyPercent: refusal.percent ?? null,
          capPercent: round(weeklyCap(weekly, now)),
          resetsAt: weekly.ok && weekly.reset !== undefined ? new Date(weekly.reset).toISOString() : null,
        },
      }),
    );
  }
  if (texts.length === 0) return undefined;
  return {
    message: `<tool_error>\nNo tool calls were executed. ${texts.join("\n")}\nReply again with the corrected text and tool_calls.\n</tool_error>`,
    failure: `Claude kept starting a Codex sub-agent over the cap: ${texts[0]}`,
  };
}

/** Counts the gpt/codex spawns in an answer that goes out to Codex. */
export function noteAgentCodexStarts(request: ResponsesRequest, calls: readonly Call[], threadId?: string): void {
  counters.starts += codexSpawns(request, calls, threadId).length;
}

// ---- the heartbeat ----

export type Heartbeat = {
  codexWeeklyPercent: number | null;
  capPercent: number;
  codexUsage: string;
  agentCodexStarts: number;
  refusals: number;
  sinceMs: number;
};

/** One `codexCapHeartbeat` line; the counts restart from zero after it. */
export async function codexCapHeartbeat(): Promise<Heartbeat> {
  const reading = await readCodexUsage();
  const now = clock();
  const weekly = codexWeekly(reading, now);
  const beat: Heartbeat = {
    codexWeeklyPercent: weekly.ok ? round(weekly.used) : null,
    capPercent: round(weeklyCap(weekly, now)),
    codexUsage: weekly.ok ? "ok" : `${weekly.reason}: ${weekly.why}`,
    agentCodexStarts: counters.starts,
    refusals: counters.refusals,
    sinceMs: now - counters.since,
  };
  counters.starts = 0;
  counters.refusals = 0;
  counters.since = now;
  console.log(JSON.stringify({ codexCapHeartbeat: beat }));
  return beat;
}

/** A heartbeat every CODEX_CAP_HEARTBEAT_MS (default 10 min). Returns a stop function. */
export function startCodexCapHeartbeat(everyMs = Number(process.env.CODEX_CAP_HEARTBEAT_MS ?? HEARTBEAT_MS)): () => void {
  if (!(everyMs > 0)) return () => {};
  const timer = setInterval(
    () => void codexCapHeartbeat().catch((cause) => console.error("codex-cap heartbeat failed:", (cause as Error).message)),
    everyMs,
  );
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Internals for the tests only. */
export const __test = {
  reset() {
    customReader = undefined;
    clock = Date.now;
    cache.clear();
    inflight.clear();
    counters.starts = 0;
    counters.refusals = 0;
    counters.since = clock();
  },
  setReader(reader: Reader) {
    customReader = reader;
    cache.clear();
  },
  setClock(next: () => number) {
    clock = next;
    counters.since = next();
  },
};
