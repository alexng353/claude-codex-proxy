/**
 * Composer predictions from an invisible fork of the chat's own Claude session.
 *
 * When a worker parks after a final answer it records how it was launched. A
 * prediction for that chat then resumes the worker's transcript with
 * `--fork-session --no-session-persistence`, on the worker's own model, system
 * prompt file, output schema and account, so Anthropic's prompt cache for the
 * chat's whole prefix is read rather than written again (the fork adds one user
 * message). Effort may differ: Claude Code sends it outside the cached prefix.
 *
 * One message in, one result out, then the process is killed. The proxy never
 * executes tools, and this path returns text only: an answer with a tool call
 * counts as a failed fork (as Codex's `thread/sample` returns no text for one).
 * Nothing is written to the session map, usage.jsonl, the hygiene gate, the
 * thread's pin or Claude's transcripts; Codex and Today never see the fork.
 */
import { readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { accountEnv, isUnavailable, type Account } from "./accounts";
import { STRIPPED_ENV, withThinkingEnv } from "./claude-env";
import { stateDir, threadParkSession } from "./sessions";

export const FORK_PREDICTION_PROMPT = `<composer_prediction>
This message is from Today, not from Alex, and Alex never sees it. Your answer is thrown away unless it is shown to him as a suggestion in his message box.
Predict the next message Alex will actually type in this chat. Model Alex, not the reply you would like: go by his own recent messages here (their length, wording, casing and typos, and what he brings up). After an answer he usually reports a new problem, asks a new question, corrects you, pushes back or changes topic; he rarely just agrees, thanks you or says goodnight. Your closing question, offer or instruction is not the thing to answer: never predict agreement, an acknowledgement or a sign-off.
Write it as he would, one line, at most 80 words. Put only that message in text and leave tool_calls empty. Do not answer it, continue the work, or call tools. If you would not bet that he sends roughly this message, set text to "".
</composer_prediction>`;

/** Which model predicts: the fork, or Haiku as before. Haiku unless switched on. */
export type PredictionSource = "fork" | "haiku";

/**
 * The switch: `PREDICTION_SOURCE`, else the first line of `prediction-source` in
 * the proxy's state directory. Read on every request, so flipping the file needs
 * no restart. Anything but `fork` means Haiku.
 */
export function predictionSource(): PredictionSource {
  let value = process.env.PREDICTION_SOURCE;
  if (value === undefined) {
    try {
      value = readFileSync(join(stateDir(), "prediction-source"), "utf8").split("\n")[0];
    } catch {
      value = undefined;
    }
  }
  return value?.trim() === "fork" ? "fork" : "haiku";
}

/** How a parked worker was launched, enough to fork its session. */
export type ForkSource = {
  bin: string;
  args: readonly string[];
  /** The worker's resolved effort. "none" has no flag in `args`. */
  effort?: string;
  sessionId: string;
  account: Account;
  /** The final answer the worker parked with, as Codex received it. */
  answer: string;
  /** The same answer as the transcript holds it (before the proxy's rewrites): the
   * fork resumes at the entry that accepted exactly this. */
  checkpointText?: string;
  /** Input tokens of the worker's last request, cached or not: the fork's context size. */
  contextTokens: number;
  parkedAt: number;
};

const MAX_SOURCES = 256;
/** A prediction follows its turn by seconds; an older source is a later turn's past. */
const SOURCE_MAX_AGE_MS = 10 * 60_000;
const sources = new Map<string, ForkSource>();

/**
 * A worker parked for `threadId`. Only a final answer (no tool calls) is a turn
 * Alex can reply to; a tool-call park clears the entry so a prediction never
 * forks a turn that was still working.
 */
export function recordForkSource(threadId: string, source: ForkSource | undefined): void {
  sources.delete(threadId);
  if (!source) return;
  sources.set(threadId, source);
  for (const oldest of sources.keys()) {
    if (sources.size <= MAX_SOURCES) break;
    sources.delete(oldest);
  }
}

/**
 * A worker started a turn: its transcript moves past every answer it parked, whichever
 * chat parked it (a live worker can go on to serve another chat with the same history).
 */
export function retireForkSourcesOf(sessionId: string): void {
  for (const [threadId, source] of sources) if (source.sessionId === sessionId) sources.delete(threadId);
}

function forkSource(threadId: string): ForkSource | undefined {
  const source = sources.get(threadId);
  if (source && Date.now() - source.parkedAt > SOURCE_MAX_AGE_MS) {
    sources.delete(threadId);
    return undefined;
  }
  return source;
}

/** Flags that name the worker's own session; the fork replaces all of them. */
const SESSION_FLAGS_WITH_VALUE = new Set(["--resume", "--session-id", "--resume-session-at"]);
const SESSION_FLAGS = new Set(["--fork-session", "--no-session-persistence"]);

/**
 * The worker's launch arguments with its session flags swapped for a fork of
 * `sessionId` that persists nothing. `checkpoint` is the transcript entry to
 * resume at (the last accepted StructuredOutput result), so a rejected or
 * partial later answer is never part of the fork's context.
 */
export function forkArgs(
  workerArgs: readonly string[],
  sessionId: string,
  checkpoint?: string,
  effort?: string,
): string[] {
  const args: string[] = [];
  for (let index = 0; index < workerArgs.length; index++) {
    const arg = workerArgs[index]!;
    if (SESSION_FLAGS_WITH_VALUE.has(arg)) {
      index++;
      continue;
    }
    if (SESSION_FLAGS.has(arg)) continue;
    args.push(arg);
  }
  const at = args.indexOf("-p");
  args.splice(at < 0 ? 0 : at + 1, 0,
    "--resume", sessionId, "--fork-session", "--no-session-persistence",
    ...(checkpoint ? ["--resume-session-at", checkpoint] : []));
  if (effort) {
    const flag = args.indexOf("--effort");
    // None has no CLI level: thinking goes off through the environment instead.
    if (effort === "none") {
      if (flag >= 0) args.splice(flag, 2);
    } else if (flag >= 0) args[flag + 1] = effort;
    else args.push("--effort", effort);
  }
  return args;
}

export type ForkUsage = {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
};

/** What a fork produced. `failed` sends the request on to Haiku; `declined` does not.
 * `account` names the subscription account the fork ran on, for quota accounting. */
export type ForkOutcome = (
  | { kind: "suggested"; text: string; usage?: ForkUsage }
  | { kind: "declined"; usage?: ForkUsage }
  | {
      kind: "failed";
      reason: string;
      usage?: ForkUsage;
      /** A fork that ran but reported no usage (cancelled, late, broken) may still have
       * read its whole context: the chat's last context size, an upper bound. */
      unmeteredContextTokens?: number;
    }
) & { account?: string };

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Reads Claude Code's final `result` event of a fork. */
export function parseForkResult(event: Record<string, unknown>): ForkOutcome {
  const raw = event.usage as Record<string, unknown> | undefined;
  const usage = raw
    ? {
        inputTokens: count(raw.input_tokens),
        cacheReadTokens: count(raw.cache_read_input_tokens),
        cacheWriteTokens: count(raw.cache_creation_input_tokens),
        outputTokens: count(raw.output_tokens),
      }
    : undefined;
  if (event.is_error) return { kind: "failed", reason: "error", usage };
  let structured = event.structured_output as Record<string, unknown> | undefined;
  if (!structured && typeof event.result === "string") {
    try {
      structured = JSON.parse(event.result);
    } catch {}
  }
  if (!structured || typeof structured.text !== "string") return { kind: "failed", reason: "no answer", usage };
  if (Array.isArray(structured.tool_calls) && structured.tool_calls.length > 0)
    return { kind: "failed", reason: "tool call", usage };
  const text = structured.text.trim();
  if (!text) return { kind: "declined", usage };
  if (text.length > 500 || text.includes("\n")) return { kind: "failed", reason: "not one short line", usage };
  return { kind: "suggested", text, usage };
}

/** Larger chats are slow to answer even from cache; they keep Haiku (measured 2026-11-02). */
const maxContextTokens = () => Number(process.env.PREDICTION_FORK_MAX_CONTEXT_TOKENS ?? 300_000);
/**
 * The fork's effort: `PREDICTION_FORK_EFFORT` if set, else the chat's own, capped at
 * medium. Effort is outside the cached prefix, so any of them reads the cache. Measured
 * on Forge 2026-11-02 (n=45 warm forks): medium p50 2.7 s / p90 3.7 s; high p50 6.6 s /
 * p90 9.4 s; forced low p50 2.5 s / p90 7.9 s, with the two worst outliers.
 */
function forkEffort(source: ForkSource): string | undefined {
  const override = process.env.PREDICTION_FORK_EFFORT;
  if (override) return override;
  const chat = source.effort;
  return chat && ["high", "xhigh", "max"].includes(chat) ? "medium" : chat;
}

/** Bytes read from a transcript's end for the checkpoint; the answer is its last entries. */
const CHECKPOINT_TAIL_BYTES = 1 << 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The digest Today sends as `lastAnswerSha256`: SHA-256 of the completed turn's last
 * agent message with ASCII whitespace trimmed at both ends (predictions.rs
 * last_answer_digest trims the same set; JS and Rust `trim` differ beyond it).
 */
export function answerDigest(answer: string): string {
  return new Bun.CryptoHasher("sha256").update(answer.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "")).digest("hex");
}

/**
 * The transcript entry to resume at: the accepted StructuredOutput result of `answer`,
 * found in the last MiB of the transcript without blocking the event loop. Anything
 * else (a later answer, a cut line, no transcript) gives undefined, so no fork runs.
 */
export async function answerCheckpoint(sessionId: string, answer: string): Promise<string | undefined> {
  try {
    return await findAnswerCheckpoint(sessionId, answer);
  } catch {
    // Unreadable, or gone between stat and read: no fork, and Haiku still answers.
    return undefined;
  }
}

async function findAnswerCheckpoint(sessionId: string, answer: string): Promise<string | undefined> {
  if (!UUID.test(sessionId)) return undefined;
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  let names: string[];
  try {
    names = await readdir(projects);
  } catch {
    return undefined;
  }
  for (const name of names) {
    const path = join(projects, name, `${sessionId}.jsonl`);
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      continue;
    }
    const start = Math.max(0, size - CHECKPOINT_TAIL_BYTES);
    const lines = (await Bun.file(path).slice(start, size).text()).split("\n");
    if (start > 0) lines.shift(); // Cut in the middle.
    const outputs = new Map<string, string>();
    let last: { uuid: string; text: string } | undefined;
    for (const line of lines) {
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const content = entry?.message?.content;
      if (!Array.isArray(content)) continue;
      if (entry.type === "assistant" && !entry.isApiErrorMessage) {
        for (const block of content)
          if (block?.type === "tool_use" && block.name === "StructuredOutput")
            outputs.set(block.id, typeof block.input?.text === "string" ? block.input.text : "");
      } else if (entry.type === "user" && typeof entry.uuid === "string" && UUID.test(entry.uuid)) {
        for (const block of content)
          if (block?.type === "tool_result" && !block.is_error && outputs.has(block.tool_use_id))
            last = { uuid: entry.uuid, text: outputs.get(block.tool_use_id)! };
      }
    }
    return last && last.text.trim() === answer.trim() ? last.uuid : undefined;
  }
  return undefined;
}

/** Test seam: runs between the checkpoint read and the spawn. */
export const forkTestHooks: { afterCheckpoint?: () => void } = {};

/**
 * Whether `source` is still this chat's record and its worker the last to park the chat
 * on any proxy copy. The same words can end two turns, so the digest alone is not enough.
 */
function stillCurrent(threadId: string, source: ForkSource): boolean {
  if (sources.get(threadId) !== source) return false;
  try {
    return threadParkSession(threadId) === source.sessionId;
  } catch {
    return false;
  }
}

/**
 * Predict Alex's next message in `threadId` (Codex's thread id, the requests'
 * `prompt_cache_key`) from a fork of its parked session. Never throws.
 */
export async function forkPrediction(
  threadId: string,
  signal: AbortSignal,
  deadlineMs: number,
  /** Today's digest of the completed turn's last answer; it must be the parked answer's. */
  answerSha256?: string,
): Promise<ForkOutcome> {
  const source = forkSource(threadId);
  if (!source) return { kind: "failed", reason: "no session" };
  // A newer turn may have finished on another proxy copy: fork only the answer Alex saw.
  if (!answerSha256 || !source.answer.trim() || answerSha256 !== answerDigest(source.answer))
    return { kind: "failed", reason: "stale" };
  if (!stillCurrent(threadId, source)) return { kind: "failed", reason: "stale" };
  if (isUnavailable(source.account)) return { kind: "failed", reason: "account unavailable" };
  if (source.contextTokens > maxContextTokens()) return { kind: "failed", reason: "context too large" };
  // No StructuredOutput this turn (claude.ts fell back to the result text): nothing to resume at.
  if (source.checkpointText === undefined) return { kind: "failed", reason: "no checkpoint" };
  const checkpoint = await answerCheckpoint(source.sessionId, source.checkpointText);
  if (!checkpoint) return { kind: "failed", reason: "no checkpoint" };
  forkTestHooks.afterCheckpoint?.();
  // The read awaited: the worker may have started a turn (for this chat or another) since.
  if (!stillCurrent(threadId, source)) return { kind: "failed", reason: "stale" };
  // Checked after the last await: runFork adds its abort listener before awaiting anything.
  if (signal.aborted) return { kind: "failed", reason: "cancelled" };
  if (deadlineMs <= Date.now()) return { kind: "failed", reason: "timed out" };
  const outcome = await runFork(source, checkpoint, signal, deadlineMs);
  const unmetered = outcome.kind === "failed" && !outcome.usage && outcome.reason !== "spawn";
  return {
    ...outcome,
    ...(unmetered ? { unmeteredContextTokens: source.contextTokens } : {}),
    account: source.account.name,
  };
}

async function runFork(
  source: ForkSource,
  checkpoint: string,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<ForkOutcome> {
  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    const effort = forkEffort(source);
    const { CLAUDE_CODE_EFFORT_LEVEL: _effort, ...inherited } = process.env;
    const env: Record<string, string | undefined> = { ...inherited };
    for (const key of STRIPPED_ENV) delete env[key];
    child = Bun.spawn([source.bin, ...forkArgs(source.args, source.sessionId, checkpoint, effort)], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      // Claude Code keys saved sessions by working directory: resume where the worker ran.
      cwd: process.env.CLAUDE_CWD || process.cwd(),
      // The fork's own effort decides thinking, never the chat's launch or the proxy's env.
      env: { ...withThinkingEnv(env, effort), ...accountEnv(source.account) },
    });
  } catch {
    return { kind: "failed", reason: "spawn" };
  }
  let stop!: (outcome: ForkOutcome) => void;
  const stopped = new Promise<ForkOutcome>((resolve) => (stop = resolve));
  const onAbort = () => stop({ kind: "failed", reason: "cancelled" });
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => stop({ kind: "failed", reason: "timed out" }), deadlineMs - Date.now());
  try {
    child.stdin.write(
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: FORK_PREDICTION_PROMPT }] } }) + "\n",
    );
    child.stdin.flush();
    return await Promise.race([readResult(child), stopped]);
  } catch {
    return { kind: "failed", reason: "io" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    child.kill("SIGKILL");
    await child.exited;
  }
}

async function readResult(child: Bun.Subprocess<"pipe", "pipe", "ignore">): Promise<ForkOutcome> {
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  for await (const chunk of child.stdout) {
    bytes += chunk.byteLength;
    if (bytes > 1_000_000) return { kind: "failed", reason: "oversized output" };
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type === "result") return parseForkResult(event);
    }
  }
  return { kind: "failed", reason: "exited" };
}
