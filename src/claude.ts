import { withAgentIdentity } from "./agent-identity";
import { STRIPPED_ENV, THINKING_OFF_ENV, withThinkingEnv } from "./claude-env";
import { authIncidentId, credentialStatus, recordCredentialObservation } from "./auth-health";
import { normalizeContext } from "./context.mjs";
import {
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  accountEnv,
  listAccounts,
  isLimitError,
  isUnavailable,
  isAuthError,
  markAuthFailed,
  markAuthSucceeded,
  markLimited,
  markTurn,
  observeRateLimit,
  pickAccount,
  soonestAccount,
  type Account,
} from "./accounts";
import { recordUsage } from "./usage";
import { failureCategory, recordFailure } from "./failures";
import { normalizeVisualizeReferences } from "./visualize";
import { repairLiteralNewlines } from "./literal-newlines";
import {
  estimateRequestTokens,
  estimateVisibleTokens,
  fitReplay,
  promptTooLong,
  replayBudget,
  replayTokens,
  retryBudget,
} from "./budget";
import {
  findSessions,
  threadPin,
  claimThreadAccount,
  pinThreadAccount,
  pruneSessions,
  registerSession,
  recordThreadPark,
  resumeCheckpoint,
  saveSession,
  stateDir,
  threadParkSession,
  readTranscriptEvidence,
  claimContinuation,
  recordParkThread,
  releaseClaims,
  releaseDrop,
  reserveDrop,
  type DropReservation,
  type SessionKey,
} from "./sessions";
import { forkPoint } from "./dropped-answer";
import { markThreadInFlight } from "./in-flight";
import { codexSpawnCorrection, noteAgentCodexStarts } from "./codex-cap";
import {
  CONVERTED_CALL_PREFIX,
  isConvertedCall,
  nativeConvertEnabled,
  NativeToolGuard,
  newNudgeState,
  noteThirdPerson,
  refusesTool,
  type NativeToolUse,
  type NudgeState,
  type TextLatch,
} from "./native-tools";
import { recordForkSource, retireForkSourcesOf } from "./prediction-fork";
import { keepwarmHolds, noteKeepwarmPark, noteKeepwarmTurnStart } from "./keepwarm";
import { recordWorkerEvent, type CloseReason, type DroppedAnswerReason, type ForkFailedStage } from "./worker-events";
import {
  conversationRequest,
  deltaRequest,
  isCompactionRequest,
  outputSchema,
  prepareClaudePrompt,
  requestTools,
  stableJson,
  systemContext,
  textFromContent,
  toolDescriptors,
  validateCompactionItems,
  type ClaudeInputBlock,
} from "./request";
import type {
  ClaudeResult,
  ProxyOutput,
  RealUsage,
  ResponseInputItem,
  ResponsesRequest,
} from "./types";

const MODEL_ALIASES: Record<string, string> = {
  "claude-opus": "opus",
  "claude-sonnet": "sonnet",
  "claude-haiku": "haiku",
};

const CODEX_TOOL_SYSTEM_PROMPT = `You are running inside a Codex agent loop. Tools described in <available_tools> are real, available Codex tools even though they are not present in Claude Code's native tool registry. Invoke them by returning their exact name and arguments in the required structured tool_calls output. Never claim that a listed Codex tool is unavailable merely because it is absent from the native registry. When a Codex browser, node_repl, cua_repl, or computer tool is listed, use it for browser requests instead of substituting WebFetch, web search, curl, or another native tool.`;

/** How many times one answer may be sent back to its worker for correction. */
const MAX_CORRECTIONS = 2;

const COMPACTION_CORRECTION: Correction = {
  message: `<compaction_error>\nNo tools were executed. This turn must produce only the handoff summary: put all of it in text and leave tool_calls empty.\n</compaction_error>`,
  failure: "Claude CLI did not return a compaction summary",
};

export function resolveModel(model: string): string {
  const resolved = MODEL_ALIASES[model] ?? model;
  if (
    !/^[a-zA-Z0-9._-]+$/.test(resolved) ||
    (!resolved.startsWith("claude-") &&
      !["opus", "sonnet", "haiku"].includes(resolved))
  ) {
    // Never substitute a Claude model. Name where the request should have gone.
    const hint = model.startsWith("gpt-")
      ? " This endpoint serves only Claude; OpenAI models route through the openai provider."
      : "";
    throw new Error(`Unsupported Claude model: ${model}.${hint}`);
  }
  return resolved;
}

// Exact desktop models whose picker offers effort, so an unset effort means the picker default.
const MEDIUM_DEFAULT_MODELS = new Set([
  "claude-opus-5-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-sonnet-5-5",
]);

export function resolveEffort(request: ResponsesRequest): string | undefined {
  const effort = request.reasoning?.effort;
  if (effort === undefined)
    return MEDIUM_DEFAULT_MODELS.has(request.model) ? "medium" : undefined;
  if (!["none", "low", "medium", "high", "xhigh", "max"].includes(effort))
    throw new Error(`Unsupported Claude effort: ${effort}`);
  return effort;
}

export { THINKING_OFF_ENV, withThinkingEnv };

/** A fresh session, or a fork of a persisted one (`--resume` + `--fork-session`
 * so concurrent continuations of one history never share a transcript). */
export type SessionLaunch = { id: string; resumeFrom?: string; resumeAt?: string };

/** Identifies a Codex request in usage records. */
export type TurnContext = {
  requestId: string;
  threadId?: string;
  pinnedAccount?: string;
  /** The pin's generation when this turn read it; the end-of-turn save compares it. */
  pinnedGeneration?: number;
  /** The account that produced the latest result for this request. */
  account?: Account;
  /** Real tokens of every worker turn of this request, shared across its failovers. */
  tally?: UsageTally;
  /** The request's text latch: prose streamed here counts even if the attempt fails. */
  text?: TextLatch;
  /** The request's dropped-answer fork, shared by all its attempts (runClaudeRequest). */
  drop?: DropState;
  /** With the switch on: this attempt's claims on the parks it continues, released when
   * the attempt ends (runClaudeRequest). */
  claim?: Claim;
  /** The client's request: a dropped-answer decision stops when it is aborted. */
  signal?: AbortSignal;
};

/**
 * A request's dropped-answer fork: none yet, serving the request, or abandoned for the one
 * full replay (one fork-failed line). Abandoned is final: the request never searches for
 * a continuation again, so it never forks or continues a second time.
 */
type DropState = {
  phase: "none" | "forked" | "abandoned";
  /** While forked: what its fork-failed line names. */
  fork?: { worker: string; thread: string; session: string; checkpoint: string; bytes: number };
};

/** The fork serving `turn`'s request failed: log it once and stop forking. Synchronous, so
 * the line is written before any retry or failure of the request can await. */
function abandonFork(turn: TurnContext, reason: DroppedAnswerReason, stage: ForkFailedStage): void {
  const drop = turn.drop;
  if (drop?.phase !== "forked" || !drop.fork) return;
  drop.phase = "abandoned";
  const fork = drop.fork;
  recordWorkerEvent({
    kind: "dropped-answer",
    ts: Date.now(),
    worker: fork.worker,
    thread: fork.thread,
    session: fork.session,
    request: turn.requestId,
    outcome: "fallback",
    reason,
    stage,
    checkpoint: fork.checkpoint,
    bytes: fork.bytes,
  });
}

/** `runs` worker turns started, `counted` of them with a complete token count. */
type UsageTally = RealUsage & { runs: number; counted: number };

const newTally = (): UsageTally =>
  ({ runs: 0, counted: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, thinking: 0 });

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Adds one result's tokens. A result missing any of the five counts, or with one
 * that is not a non-negative safe integer, is left uncounted, as is one whose sums
 * would stop being exact: the request then reports nothing rather than a total that
 * misses part of a turn or calls an unknown count 0.
 */
function tallyUsage(tally: UsageTally, usage: Record<string, unknown> | undefined): void {
  if (!usage) return;
  const input = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const output = count(usage.output_tokens);
  const thinking = count((usage.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens);
  if (input === undefined || cacheRead === undefined || cacheWrite === undefined) return;
  if (output === undefined || thinking === undefined) return;
  const sum: RealUsage = {
    input: tally.input + input,
    cache_read: tally.cache_read + cacheRead,
    cache_write: tally.cache_write + cacheWrite,
    output: tally.output + output,
    thinking: tally.thinking + thinking,
  };
  if (!Object.values(sum).every(Number.isSafeInteger)) return;
  Object.assign(tally, sum);
  tally.counted++;
}

/** The request's real tokens, only when every worker turn it started was counted. */
function realUsage(tally: UsageTally): RealUsage | undefined {
  if (tally.runs === 0 || tally.counted !== tally.runs) return undefined;
  const { input, cache_read, cache_write, output, thinking } = tally;
  return { input, cache_read, cache_write, output, thinking };
}

export function buildClaudeArgs(
  request: ResponsesRequest,
  session?: SessionLaunch,
  /** The system prompt, when it is not the request's own (a dropped-answer fork's source). */
  prompt = systemPrompt(request),
): string[] {
  const effort = resolveEffort(request);
  return [
    ...(effort && effort !== "none" ? ["--effort", effort] : []),
    "-p",
    "--dangerously-skip-permissions",
    ...sessionArgs(session),
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    resolveModel(request.model),
    "--safe-mode",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--tools",
    "",
    "--system-prompt-file",
    promptFile(prompt),
    "--json-schema",
    JSON.stringify(outputSchema(request.tools ?? [])),
  ];
}

function sessionArgs(session?: SessionLaunch): string[] {
  if (!session) return ["--no-session-persistence"];
  return [
    ...(session.resumeFrom
      ? ["--resume", session.resumeFrom, "--fork-session"]
      : []),
    "--session-id",
    session.id,
    ...(session.resumeAt ? ["--resume-session-at", session.resumeAt] : []),
  ];
}

export function systemPrompt(request: ResponsesRequest): string {
  // A named chat's identity line comes first, right after Claude Code's own fixed prefix.
  return [request.agentIdentity, CODEX_TOOL_SYSTEM_PROMPT, systemContext(request)]
    .filter(Boolean)
    .join("\n\n");
}

const systemPromptDir = () => join(stateDir(), "system-prompts");

/**
 * The system prompt goes through a file because a tool registry easily exceeds
 * Linux's 128 KiB limit on one argv entry. Content addressing lets concurrent
 * workers share it; rewriting through a rename refreshes its age for pruning
 * without exposing a partial file to a starting worker.
 *
 * A file that already exists has the same content, so only its age is
 * refreshed: rewriting a large prompt on every launch put a write on the
 * HTTP thread that a busy disk could stall (proxy-sync-io-stall).
 */
export function systemPromptFile(request: ResponsesRequest): string {
  return promptFile(systemPrompt(request));
}

function promptFile(prompt: string): string {
  const directory = systemPromptDir();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${sha256(prompt)}.txt`);
  try {
    const now = new Date();
    utimesSync(path, now, now);
    return path;
  } catch {
    // Missing (or pruned just now): write it.
  }
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, prompt, { mode: 0o600 });
  renameSync(temporary, path);
  return path;
}

// Claude Code reads the file when a worker starts, and every launch rewrites
// it, so a day-old file belongs to no worker that could still need it.
const SYSTEM_PROMPT_RETENTION_MS = 86_400_000;

function pruneSystemPrompts(): void {
  const directory = systemPromptDir();
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  const cutoff = Date.now() - SYSTEM_PROMPT_RETENTION_MS;
  for (const name of names) {
    const path = join(directory, name);
    try {
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // Another launch may have replaced or removed it; nothing to clean.
    }
  }
}

type PendingTurn = {
  resolve: (result: ClaudeResult) => void;
  reject: (error: Error) => void;
  // Plain text the model wrote this turn outside StructuredOutput.
  prose: string[];
  // The request's text latch (see TurnContext.text).
  text?: TextLatch;
  // Native tool_uses other than StructuredOutput (see native-tools.ts).
  nativeTools: NativeToolUse[];
  // The same, by tool_use id, so each in-query result finds its own call.
  nativeById: Map<string, NativeToolUse>;
  // Whether any tool_result has come yet: a native call after one is a retry.
  sawResult: boolean;
  // Assistant events so far, naming a message that came without an id.
  events: number;
  // StructuredOutput tool_use ids this run streamed.
  structuredIds: Set<string>;
  // Every one Claude Code accepted (a tool_result that is not an error): the answer's
  // transcript anchor when there is exactly one.
  acceptedIds: Set<string>;
  // The switch was on when this run started: only then are those ids collected.
  trackAnswer: boolean;
};
/** What the worker answered last, so the next request can be checked against it. */
type LastTurn = { text: string; callIds: Set<string> };

/**
 * A worker's park before its current one, kept so that a request which drops the
 * current park's answer can fork at this one (dropped-answer.ts).
 */
type PreviousPark = {
  /** The chat whose request produced that park; unset when it had none. */
  threadId: string | undefined;
  seenCount: number;
  prefixHash: string;
  lastTurn: LastTurn;
  /** That answer as the model wrote it: the text its transcript checkpoint holds. */
  rawAnswer: string | undefined;
  /** The StructuredOutput tool_use ids Claude Code accepted in that answer's run. */
  answerIds: readonly string[];
};

/**
 * Idle workers, least recently used first. Claude Code caches a conversation
 * only at the end of its own message history, so a new process that receives
 * the conversation re-flattened into one message misses the cache entirely.
 * Workers therefore stay alive across Codex turns, including final answers
 * and tool searches, and receive only the items they have not seen.
 */
const idleWorkers = new Set<ClaudeWorker>();
/** Every running worker, so pruning never deletes a transcript in use. */
const liveWorkers = new Set<ClaudeWorker>();

const PRUNE_INTERVAL_MS = 300_000;
let lastPrune = 0;

function maybePrune(): void {
  if (Date.now() - lastPrune < PRUNE_INTERVAL_MS) return;
  lastPrune = Date.now();
  try {
    pruneSessions(
      Number(process.env.CLAUDE_SESSION_RETENTION_MS ?? 3_600_000),
      new Set([...liveWorkers].map((worker) => worker.sessionId)),
    );
  } catch (error) {
    console.error("Unable to prune Claude sessions:", (error as Error).message);
  }
  pruneSystemPrompts();
}

class ClaudeWorker {
  readonly model: string;
  readonly effort: string | undefined;
  readonly toolSignature: string;
  readonly instructions: string | undefined;
  readonly agentIdentity: string | undefined;
  readonly sessionId = crypto.randomUUID();
  readonly key: SessionKey;
  readonly account: Account;
  /** Count and hash of the Codex input items this worker has consumed. */
  seenCount = 0;
  prefixHash = "";
  lastTurn: LastTurn = { text: "", callIds: new Set() };
  /** Native tool_uses (not StructuredOutput) the latest run produced. */
  nativeToolUses: NativeToolUse[] = [];
  private readonly subprocess: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private pending?: PendingTurn;
  readonly workerId = crypto.randomUUID();
  private workerTurn = 0;
  private turn: TurnContext = { requestId: "" };
  private attempt = 1;
  private observedCredentials: string | undefined;
  readonly spawnCredentials: string | undefined;
  readonly spawnAuthMode: "token" | "login";
  private observedAuthIncident: string | undefined;
  private stderr = "";
  private idleTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  /** The stored session this process forked, if it did not start fresh. */
  private readonly resumedFrom?: string;
  /** How this process was started, so a composer prediction can fork its session. */
  private readonly bin: string;
  private readonly launchArgs: string[];
  /** Input tokens (cached or not) of the last request: what a fork of it would read. */
  private contextTokens = 0;
  /** Cache tokens of the last run, all its calls: whether it started warm or cold. */
  private lastCache = { read: 0, write: 0 };
  /** The last StructuredOutput text as the model wrote it, before any substitution:
   * what the transcript holds, so a prediction fork can find its entry. Unset when
   * the answer came without one (then the transcript has no entry for it). */
  private rawAnswer: string | undefined;
  /** The accepted StructuredOutput tool_use ids of the last successful run, from the
   * stream only; none when that run streamed no accepted call. */
  private answerIds: readonly string[] = [];
  /** The park before the current one; set when a request claims this worker. */
  previousPark: PreviousPark | undefined;
  /** The system prompt this process was launched with. */
  readonly launchPrompt: string;
  /** False for a dropped-answer fork: its parks are never saved for a stored resume (its
   * own next turns still continue it live). */
  private readonly storable: boolean;
  /** A dropped-answer fork, for its whole life: the launch prompt it shares with its source
   * and the call ids of the answer it dropped. A failover or replay from it is always a full
   * replay, and an output for one of those calls never continues it. */
  readonly forkOrigin: { prompt: string; droppedCallIds: ReadonlySet<string> } | undefined;
  /** Reserved for a dropped-answer decision: no keepwarm ping may fork it meanwhile. */
  private reserved = false;
  /** Server-owned rulings (runIsolatedClaude): no session, no telemetry. */
  private readonly ephemeral: boolean;
  private readonly startedAt = Date.now();
  private parkedAt: number | undefined;
  /** A run is in progress, for the launch line's count of parallel workers. */
  private busy = false;
  private closeLogged = false;

  constructor(
    request: ResponsesRequest,
    account: Account,
    resumeFrom?: string,
    resumeAt?: string,
    ephemeral = false,
    /** A dropped-answer fork: its source's launch prompt and the call ids it dropped. */
    fork?: { prompt: string; droppedCallIds: ReadonlySet<string> },
  ) {
    this.account = account;
    this.ephemeral = ephemeral;
    const credentials = credentialStatus(account);
    this.spawnCredentials = credentials.version;
    this.spawnAuthMode = credentials.authMode;
    this.resumedFrom = resumeFrom;
    this.model = request.model;
    this.effort = resolveEffort(request);
    this.toolSignature = toolSignature(request);
    this.instructions = request.instructions;
    this.agentIdentity = request.agentIdentity;
    this.key = sessionKey(request);
    if (!ephemeral) maybePrune();
    try {
      if (!ephemeral) registerSession(this.sessionId, this.key);
    } catch (error) {
      // The map only saves cache; a broken database must not block inference.
      console.error("Unable to register Claude session:", (error as Error).message);
    }
    const { CLAUDE_CODE_EFFORT_LEVEL: _effortLevel, ...env } = process.env;
    for (const key of STRIPPED_ENV) delete env[key];
    this.bin = process.env.CLAUDE_BIN ?? "claude";
    this.launchPrompt = fork?.prompt ?? systemPrompt(request);
    this.storable = !fork;
    this.forkOrigin = fork;
    this.launchArgs = buildClaudeArgs(request, ephemeral ? undefined : {
      id: this.sessionId,
      resumeFrom,
      resumeAt: resumeFrom ? resumeAt : undefined,
    }, this.launchPrompt);
    this.subprocess = Bun.spawn(
      [this.bin, ...this.launchArgs],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        cwd: process.env.CLAUDE_CWD || process.cwd(),
        env: { ...withThinkingEnv(env, this.effort), ...accountEnv(account) },
      },
    );
    liveWorkers.add(this);
    void this.readStdout().catch((cause) => this.fail(cause));
    const stderrRead = this.readStderr().catch(() => {});
    void this.subprocess.exited.then(async (exitCode) => {
      // Helpers may inherit the pipe; allow diagnostics to drain without hanging exit.
      await Promise.race([stderrRead, Bun.sleep(1000)]);
      this.closed = true;
      idleWorkers.delete(this);
      liveWorkers.delete(this);
      // Exited before anything closed it: the CLI died or quit by itself.
      this.recordClose("process-exit");
      if (this.pending) {
        const message =
          this.stderr.trim() || `Claude CLI exited with code ${exitCode}`;
        this.pending.reject(new Error(message));
        this.pending = undefined;
      }
    });
  }

  async run(
    content: ClaudeInputBlock[],
    turn: TurnContext,
    attempt: number,
  ): Promise<ClaudeResult> {
    if (this.closed) throw new Error("Claude CLI worker is closed");
    if (this.pending)
      throw new Error("Claude CLI worker is already processing a turn");
    this.turn = turn;
    if (turn.tally) turn.tally.runs++;
    turn.account = this.account;
    // A real turn: keepwarm stops holding this worker and notes the chat's gap.
    noteKeepwarmTurnStart(turn.threadId, this);
    if (this.workerTurn === 0 && !this.ephemeral)
      recordWorkerEvent({
        kind: "launch",
        ts: Date.now(),
        worker: this.workerId,
        thread: turn.threadId,
        session: this.sessionId,
        resumed_from: this.resumedFrom,
        ...(this.storable ? {} : { storable: false as const }),
        account: this.account.name,
        model: this.model,
        parallel: turn.threadId
          ? [...liveWorkers].filter((other) => other !== this && other.busy && other.turn.threadId === turn.threadId).length
          : 0,
      });
    this.busy = true;
    this.parkedAt = undefined;
    // The chat moved past its last answer (a new turn, a correction, a compaction):
    // no prediction may fork it any more until this worker parks a final answer again.
    if (turn.threadId) recordForkSource(turn.threadId, undefined);
    retireForkSourcesOf(this.sessionId);
    // This worker now holds the chat's latest turn, on whichever proxy copy: an older
    // park elsewhere stops being forkable now, even if this turn's own park write fails.
    if (turn.threadId)
      try {
        recordThreadPark(turn.threadId, this.sessionId);
      } catch (error) {
        console.error("Unable to record the thread's park:", (error as Error).message);
      }
    // The account actually serving this attempt (a reused worker, a failover).
    markTurn(this.account);
    this.attempt = attempt;
    this.observedAuthIncident = authIncidentId(this.account);
    this.observedCredentials = credentialStatus(this.account).version;
    recordCredentialObservation(this.account, this.observedCredentials);
    this.workerTurn++;
    idleWorkers.delete(this);
    clearTimeout(this.idleTimer);
    const timeoutMs = Number(process.env.CLAUDE_TIMEOUT_MS ?? 900_000);
    return await new Promise<ClaudeResult>((resolve, reject) => {
      const timeout = setTimeout(
        () => this.fail(new Error(`Claude CLI timed out after ${timeoutMs}ms`), "timeout"),
        timeoutMs,
      );
      this.pending = {
        resolve: (result) => {
          clearTimeout(timeout);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timeout);
          this.noteFailure(undefined, error.message);
          reject(error);
        },
        prose: [],
        text: turn.text,
        nativeTools: [],
        nativeById: new Map(),
        sawResult: false,
        structuredIds: new Set(),
        acceptedIds: new Set(),
        trackAnswer: droppedAnswerForkOn(),
        events: 0,
      };
      const message = { type: "user", message: { role: "user", content } };
      this.subprocess.stdin.write(`${JSON.stringify(message)}\n`);
      this.subprocess.stdin.flush();
    });
  }

  /** Started with --resume --fork-session (a stored session or a dropped-answer fork). */
  get forked(): boolean {
    return this.resumedFrom !== undefined;
  }

  /** The chat of this worker's latest turn. */
  get threadId(): string | undefined {
    return this.turn.threadId;
  }

  /** An output for a call of the answer a fork dropped: it never continues the fork. */
  carriesDroppedCall(delta: ResponseInputItem[]): boolean {
    const dropped = this.forkOrigin?.droppedCallIds;
    return dropped !== undefined && delta.some((item) => item.call_id !== undefined && dropped.has(item.call_id));
  }

  /** Reserved for a dropped-answer decision (claimDroppedAnswer): keepwarm stops on it. */
  reserve(): void {
    this.reserved = true;
  }

  isReserved(): boolean {
    return this.reserved;
  }

  /** A request claimed this parked worker: keep the park it extends (dropped-answer.ts). */
  beginRequest(): void {
    this.previousPark = {
      threadId: this.turn.threadId,
      seenCount: this.seenCount,
      prefixHash: this.prefixHash,
      lastTurn: this.lastTurn,
      rawAnswer: this.rawAnswer,
      answerIds: this.answerIds,
    };
  }

  /** Park the worker until the conversation's next request, or evict it. */
  park(input: ResponseInputItem[], lastTurn: LastTurn): void {
    if (this.closed) return;
    this.busy = false;
    this.parkedAt = Date.now();
    this.seenCount = input.length;
    this.prefixHash = prefixHash(input, input.length);
    this.lastTurn = lastTurn;
    // A fork's session was launched with its source's prompt and drops call ids only this
    // process knows, so a stored resume could not rebuild it: it continues live only.
    if (this.storable)
      try {
        saveSession({
          ...this.key,
          sessionId: this.sessionId,
          seenCount: this.seenCount,
          prefixHash: this.prefixHash,
          lastText: lastTurn.text,
          lastCallIds: [...lastTurn.callIds],
        });
      } catch (error) {
        console.error("Unable to save Claude session:", (error as Error).message);
      }
    // The chat this stored row belongs to, so no proxy copy resumes it while that chat's
    // dropped answer is being decided (sessions.ts claimContinuation).
    if (this.storable && this.turn.threadId && droppedAnswerForkOn())
      try {
        recordParkThread(this.sessionId, this.turn.threadId);
      } catch (error) {
        console.error("Unable to record the park's chat:", (error as Error).message);
      }
    if (this.turn.threadId) {
      try {
        recordThreadPark(this.turn.threadId, this.sessionId);
      } catch (error) {
        // A missing park record only costs forks (they fall back to Haiku).
        console.error("Unable to record the thread's park:", (error as Error).message);
      }
      recordForkSource(
        this.turn.threadId,
        lastTurn.callIds.size === 0
          ? {
              bin: this.bin,
              args: this.launchArgs,
              // "none" has no flag in args: the fork needs it to turn thinking off too.
              effort: this.effort,
              sessionId: this.sessionId,
              account: this.account,
              answer: lastTurn.text,
              checkpointText: this.rawAnswer,
              contextTokens: this.contextTokens,
              parkedAt: Date.now(),
            }
          : undefined,
      );
      try {
        noteKeepwarmPark({
          threadId: this.turn.threadId,
          worker: this,
          bin: this.bin,
          args: this.launchArgs,
          effort: this.effort,
          account: this.account,
          checkpointText: this.rawAnswer,
          toolCalls: lastTurn.callIds.size > 0,
          cacheRead: this.lastCache.read,
          cacheWrite: this.lastCache.write,
        });
      } catch (error) {
        // Keepwarm only saves cache; it must never break a park.
        console.error("keepwarm: unable to note the park:", (error as Error).message);
      }
    }
    idleWorkers.delete(this);
    idleWorkers.add(this);
    const maxIdle = Number(process.env.CLAUDE_MAX_IDLE_WORKERS ?? 8);
    for (const oldest of idleWorkers) {
      if (idleWorkers.size <= maxIdle) break;
      // Keepwarm holds Bubble's worker (keepwarm.ts); evict the next one instead.
      if (keepwarmHolds(oldest)) continue;
      oldest.close("evicted");
    }
    // Claude Code writes cache entries with a 1-hour TTL; keep the process just
    // under that so a user returning within the hour still hits its cache.
    const idleMs = Number(process.env.CLAUDE_SESSION_IDLE_MS ?? 3_300_000);
    const expire = () => {
      // Held for keepwarm: look again later; it closes once the hold ends.
      if (keepwarmHolds(this)) {
        this.idleTimer = setTimeout(expire, Math.min(60_000, idleMs));
        this.idleTimer.unref?.();
        return;
      }
      this.close("idle-expiry");
    };
    this.idleTimer = setTimeout(expire, idleMs);
    this.idleTimer.unref?.();
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** The account's credentials changed since spawn: such a worker is not reused. */
  authChanged(): boolean {
    const credentials = credentialStatus(this.account);
    // Login workers refresh their own credentials; only installed tokens are fixed at spawn.
    return this.spawnAuthMode !== credentials.authMode ||
      (this.spawnAuthMode === "token" && this.spawnCredentials !== credentials.version);
  }

  /** Close the worker; the first close's `reason` is logged (worker-events.ts). */
  close(reason: CloseReason): void {
    idleWorkers.delete(this);
    if (this.closed) return;
    this.closed = true;
    this.busy = false;
    this.recordClose(reason);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    try {
      this.subprocess.stdin.end();
    } catch {}
  }

  private recordClose(reason: CloseReason): void {
    if (this.closeLogged || this.ephemeral) return;
    this.closeLogged = true;
    const now = Date.now();
    recordWorkerEvent({
      kind: "close",
      ts: now,
      worker: this.workerId,
      thread: this.turn.threadId,
      session: this.sessionId,
      account: this.account.name,
      reason,
      idle_ms: this.parkedAt === undefined ? null : now - this.parkedAt,
      turns: this.workerTurn,
      age_ms: now - this.startedAt,
    });
  }

  /** This worker's turn is replayed on `next` (worker-events.ts, WorkerFailover). */
  noteFailover(next: Account): void {
    if (this.ephemeral) return;
    recordWorkerEvent({
      kind: "failover",
      ts: Date.now(),
      worker: this.workerId,
      thread: this.turn.threadId,
      from: this.account.name,
      to: next.name,
    });
  }

  abort(reason: CloseReason): void {
    this.close(reason);
    try {
      this.subprocess.kill();
    } catch {}
  }

  cancelIsolated(): void {
    this.fail(new Error("Isolated ruling cancelled"));
    try { this.subprocess.kill("SIGKILL"); } catch {}
  }

  private fail(cause: unknown, reason: CloseReason = "error"): void {
    const pending = this.pending;
    this.pending = undefined;
    this.abort(reason);
    pending?.reject(cause instanceof Error ? cause : new Error(String(cause)));
  }

  /**
   * Logs a failed turn and benches this account when the error shows it is out
   * of quota or signed out, so the request can fail over to another account.
   */
  private noteFailure(status: unknown, message: string): void {
    if (isLimitError(status, message)) markLimited(this.account);
    if (isAuthError(status, message)) {
      const credentials = credentialStatus(this.account);
      // An expired bearer can fail after a transient refresh outage. Retain routing
      // backoff, but only demand login for a dead marker or a structured 401
      // rejecting this turn's fresh bearer. Helper stderr is not auth evidence.
      const current = this.spawnAuthMode === "token" ? this.spawnCredentials : this.observedCredentials;
      const failed = credentials.state === "failed" ||
        (status === 401 && credentials.version === current && (credentials.authMode === "token" || (credentials.expiresAt ?? 0) > Date.now() + 5 * 60_000));
      // A retired worker says nothing about the replacement token, including cooldown.
      if (this.spawnAuthMode !== "token" || credentials.version === this.spawnCredentials) markAuthFailed(this.account, failed);
    }
    recordFailure({
      event: "failure",
      requestId: this.turn.requestId,
      account: this.account.name,
      workerId: this.workerId,
      attempt: this.attempt,
      category: failureCategory(status, message),
      status: typeof status === "number" ? status : undefined,
    });
  }

  private async readStdout(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of this.subprocess.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) this.acceptLine(line);
    }
    if (buffer) this.acceptLine(buffer);
  }

  private acceptLine(line: string): void {
    let event:
      | ClaudeResult
      | { type: "rate_limit_event"; rate_limit_info?: Record<string, unknown> }
      | { type: "assistant"; message?: { id?: string; content?: Array<{ type: string; text?: string; name?: string; id?: string; input?: unknown }> } }
      | { type: "user"; message?: { content?: unknown } }
      | undefined;
    try {
      event = JSON.parse(line);
    } catch {
      return; // The CLI also prints non-JSON diagnostics.
    }
    if (event?.type === "rate_limit_event") {
      observeRateLimit(this.account, event.rate_limit_info ?? {});
      return;
    }
    if (event?.type === "assistant") {
      const pending = this.pending;
      const messageId = typeof event.message?.id === "string" ? event.message.id : `event-${pending?.events ?? 0}`;
      if (pending) pending.events++;
      for (const block of event.message?.content ?? []) {
        if (block.type === "text" && block.text?.trim()) {
          pending?.prose.push(block.text);
          // Latched now: a failed attempt's prose is replayed away, never shown (Hypatia-pntcf2-r1 H2).
          if (pending?.text) pending.text.sawText = true;
        }
        if (pending?.trackAnswer && block.type === "tool_use" && block.name === "StructuredOutput" && typeof block.id === "string" && block.id)
          pending.structuredIds.add(block.id);
        if (pending && block.type === "tool_use" && typeof block.name === "string" && block.name !== "StructuredOutput") {
          const use: NativeToolUse = {
            id: typeof block.id === "string" ? block.id : "",
            name: block.name,
            // Arguments are kept only when they may be converted.
            input: nativeConvertEnabled() ? block.input : undefined,
            messageId,
            afterResult: pending.sawResult,
            refused: false,
          };
          pending.nativeTools.push(use);
          if (use.id) pending.nativeById.set(use.id, use);
        }
      }
      return;
    }
    if (event?.type === "user") {
      // Claude Code's in-query results for those calls. Only its "No such tool
      // available: <name>" error on the call's own id proves the call never ran, which
      // is what lets the proxy convert it.
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      for (const block of content as Array<{ type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }>) {
        if (block?.type !== "tool_result") continue;
        if (this.pending) this.pending.sawResult = true;
        // Only an accepted StructuredOutput call anchors the answer; a schema error never does.
        if (this.pending?.trackAnswer && !block.is_error && typeof block.tool_use_id === "string" && this.pending.structuredIds.has(block.tool_use_id))
          this.pending.acceptedIds.add(block.tool_use_id);
        const use = typeof block.tool_use_id === "string" ? this.pending?.nativeById.get(block.tool_use_id) : undefined;
        if (!use) continue;
        use.refused = refusesTool(use.name, block.is_error, block.content);
      }
      return;
    }
    if (event?.type !== "result" || !this.pending) return;
    this.nativeToolUses = this.pending.nativeTools;
    if (!event.is_error) markAuthSucceeded(this.account, this.observedAuthIncident);
    // The model sometimes answers in plain text and then submits StructuredOutput
    // with empty text; keep the answer instead of returning nothing to Codex.
    const output = event.structured_output;
    if (!event.is_error) {
      this.rawAnswer = output?.text;
      if (this.pending.trackAnswer) this.answerIds = [...this.pending.acceptedIds];
    }
    if (!event.is_error && output && !output.text.trim() && this.pending.prose.length)
      event.structured_output = { ...output, text: this.pending.prose.join("\n\n") };
    if (event.is_error)
      this.noteFailure(event.api_error_status, resultErrorText(event));
    const usage = (event as { usage?: Record<string, unknown> }).usage;
    if (usage) {
      // The result's usage sums every API call of the query; the context a fork would
      // read is the last call's input.
      const calls = Array.isArray(usage.iterations) ? (usage.iterations as Record<string, unknown>[]) : [];
      const last = calls.at(-1) ?? usage;
      this.contextTokens = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
        .reduce((sum, key) => sum + (typeof last[key] === "number" ? (last[key] as number) : 0), 0);
      const tokens = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
      this.lastCache = { read: tokens("cache_read_input_tokens"), write: tokens("cache_creation_input_tokens") };
    }
    if (this.turn.tally) tallyUsage(this.turn.tally, usage);
    recordUsage(event, {
      requestId: this.turn.requestId,
      workerId: this.workerId,
      workerTurn: this.workerTurn,
      model: this.model,
      effort: this.effort,
      attempt: this.attempt,
      launchMode: "minimal",
      resumed: this.resumedFrom !== undefined,
      threadId: this.turn.threadId,
      sessionId: this.sessionId,
      resumedFrom: this.resumedFrom,
      account: this.account.name,
    });
    const pending = this.pending;
    this.pending = undefined;
    pending.resolve(event);
  }

  private async readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of this.subprocess.stderr)
      this.stderr = (
        this.stderr + decoder.decode(chunk, { stream: true })
      ).slice(-65_536);
  }
}

/** Item types the model produced; Codex echoes them back in the next request. */
const MODEL_OUTPUT_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "computer_call",
  "tool_search_call",
]);

export function prefixHash(input: ResponseInputItem[], count: number): string {
  return prefixHashes(input, [count]).get(count)!;
}

/** prefixHash for several counts in one pass over the input. */
export function prefixHashes(
  input: ResponseInputItem[],
  counts: Iterable<number>,
): Map<number, string> {
  const wanted = new Set(counts);
  const hashes = new Map<number, string>();
  const hasher = new Bun.CryptoHasher("sha256");
  const limit = Math.min(Math.max(0, ...wanted), input.length);
  for (let count = 0; ; count++) {
    if (wanted.has(count)) hashes.set(count, hasher.copy().digest("hex"));
    if (count >= limit) break;
    // Server-assigned ids and statuses are not conversation content.
    const { id: _id, status: _status, ...content } = input[count] as Record<
      string,
      unknown
    >;
    hasher.update(stableJson(content));
    hasher.update("\n");
  }
  // A count past the end covers the whole input, as slice() would.
  for (const count of wanted)
    if (!hashes.has(count)) hashes.set(count, hasher.copy().digest("hex"));
  return hashes;
}

/**
 * New items after a worker's last turn, excluding Codex's echo of that turn.
 * Returns undefined unless the echo accounts for exactly the worker's answer,
 * so an edited, forked, or compacted history always starts a fresh worker.
 */
export function conversationDelta(
  items: ResponseInputItem[],
  lastTurn: LastTurn,
): ResponseInputItem[] | undefined {
  const unmatchedCalls = new Set(lastTurn.callIds);
  const expectedText = lastTurn.text.trim();
  let textMatched = expectedText === "";
  const delta: ResponseInputItem[] = [];
  for (const item of items) {
    if (item.type && MODEL_OUTPUT_TYPES.has(item.type)) {
      if (!item.call_id || !unmatchedCalls.delete(item.call_id)) return undefined;
      // A call the proxy converted from a native tool_use is not in the worker's
      // transcript as a call it made (it saw only a refusal), so its echo is shown
      // to it, before the call's result.
      if (item.call_id.startsWith(CONVERTED_CALL_PREFIX)) delta.push(item);
      continue;
    }
    if (item.role === "assistant") {
      if (textMatched || textFromContent(item.content).trim() !== expectedText)
        return undefined;
      textMatched = true;
      continue;
    }
    delta.push(item);
  }
  if (unmatchedCalls.size > 0 || !textMatched || delta.length === 0)
    return undefined;
  return delta;
}

function claimWorker(
  request: ResponsesRequest,
  account?: Account,
  /** With the switch on: the turn's claim (sessions.ts claimContinuation). */
  claim?: Claim,
): { worker: ClaudeWorker; delta: ResponseInputItem[] } | undefined {
  const input = inputItems(request);
  const effort = resolveEffort(request);
  const signature = toolSignature(request);
  // Most recently parked first.
  for (const worker of [...idleWorkers].reverse()) {
    const changedAuth = worker.authChanged();
    if (changedAuth || isUnavailable(worker.account)) {
      worker.close(changedAuth ? "auth-changed" : "account-unavailable");
      continue;
    }
    // A chat with a dropped answer being decided: none of its parks may be claimed until
    // the decision, so no request continues a history the fork is about to replace.
    if (worker.threadId !== undefined && pendingDrops.has(worker.threadId)) continue;
    if (
      (account && worker.account.name !== account.name) ||
      worker.model !== request.model ||
      worker.effort !== effort ||
      worker.instructions !== request.instructions ||
      worker.agentIdentity !== request.agentIdentity ||
      worker.toolSignature !== signature ||
      input.length <= worker.seenCount ||
      prefixHash(input, worker.seenCount) !== worker.prefixHash
    )
      continue;
    const delta = conversationDelta(
      input.slice(worker.seenCount),
      worker.lastTurn,
    );
    if (!delta) continue;
    // A dropped-answer fork never made the calls of the answer it dropped.
    if (worker.carriesDroppedCall(delta)) continue;
    // Any proxy copy may be deciding this chat's dropped answer: claim the park in the
    // shared database first (refused while a reservation holds its chat; fail closed).
    if (claim && !takeClaim(claim, worker.sessionId, false)) continue;
    // Claim it so a concurrent fork of the same history gets its own worker.
    idleWorkers.delete(worker);
    if (claim) worker.beginRequest();
    return { worker, delta };
  }
  return undefined;
}

/** A turn's claims on the parks it continues (switch on): released when the turn ends. */
type Claim = { holder: string; threadId: string | undefined };

/** How long a claim or a reservation stands if its process dies holding it. */
const RESERVE_MS = 120_000;
const reserveMs = () => {
  const value = Number(process.env.PROXY_DROPPED_ANSWER_RESERVE_MS);
  return value > 0 ? value : RESERVE_MS;
};

function takeClaim(claim: Claim, sessionId: string, stored: boolean): boolean {
  try {
    return claimContinuation(sessionId, claim.holder, claim.threadId, stored, reserveMs());
  } catch (error) {
    console.error("Unable to claim the continuation:", (error as Error).message);
    return false;
  }
}

/** The items after a worker's park are only messages: no echo of its answer, no tool output. */
const steerOnly = (items: ResponseInputItem[]): boolean =>
  items.every(
    (item) =>
      (item.type === undefined || item.type === "message") &&
      (item.role === "user" || item.role === "developer" || item.role === "system"),
  );

/**
 * Chats whose dropped answer this process is deciding, to the source park's session: set
 * synchronously before the first await and released in a finally on every path (or at
 * once when the client leaves). While set, no other request of the chat decides a drop
 * here and no park of the chat is claimed here (claimWorker). Across proxy copies the
 * same exclusion is the shared pending_drops row (sessions.ts reserveDrop): while it
 * stands, no copy claims any park of the chat, live or stored (claimContinuation).
 */
const pendingDrops = new Map<string, string>();

/** Test seams: around the reservation and the source's transcript read. */
export const droppedAnswerTestHooks: {
  /** After the park is reserved here, before the shared reservation is written. */
  beforeReserve?: () => void;
  /** Between the transcript read and its second stat. */
  duringRead?: () => void;
  /** After the read, before the checks that run after it; awaited when it returns a
   * promise, so a test can run another request while the drop is pending. */
  afterRead?: (source: { close(reason: CloseReason): void }) => void | Promise<void>;
  /** After the reservation is released, in the finally. */
  afterRelease?: () => void;
  /** Before a fork's worker is constructed, and before its prompt is prepared. */
  beforeForkLaunch?: () => void;
  beforeForkPrepare?: () => void;
  readonly pending: ReadonlyMap<string, string>;
} = { pending: pendingDrops };

/** The dark switch: forks only with PROXY_DROPPED_ANSWER_FORK=1 (or true, on). Off is
 * 570bf29's behaviour: no fork bookkeeping, no fork tables, and a synchronous lookup. */
const droppedAnswerForkOn = () => ["1", "true", "on"].includes(process.env.PROXY_DROPPED_ANSWER_FORK ?? "");

/**
 * The most of a transcript read to anchor a fork; a larger one replays in full. The
 * largest proxy transcript on Forge in the week to Dec 10 was 7.1 MB (149 files, p99
 * 6.7 MB): 16 MiB is over twice that. The parse time is not measured.
 */
const DROPPED_ANSWER_MAX_BYTES = 16 * 1024 * 1024;
const droppedAnswerMaxBytes = () => {
  const value = Number(process.env.PROXY_DROPPED_ANSWER_MAX_BYTES);
  return value > 0 ? value : DROPPED_ANSWER_MAX_BYTES;
};

/** The chat's pin names the source's account, and that account can serve: compared
 * directly, never through a substitute for an unavailable pin. */
const pinMatches = (threadId: string, source: ClaudeWorker): boolean =>
  threadPin(threadId)?.account === source.account.name && !isUnavailable(source.account);

/**
 * Why `source` cannot fork for this request, from what is known before its transcript is
 * read (dropped-answer.ts). A reason here takes no reservation: the park stays live and
 * its stored session resumable, and the fallback line has no bytes.
 */
function forkBlock(
  source: ClaudeWorker,
  request: ResponsesRequest,
  threadId: string,
  after: ResponseInputItem[],
  account: Account,
): DroppedAnswerReason | undefined {
  const previous = source.previousPark;
  if (!steerOnly(after)) return "not-steer-only";
  if (source.forked) return "fork-session-worker";
  if (!previous) return "first-turn";
  // Missing is never a match: a park with no chat came from a request without one.
  if (source.threadId === undefined || source.threadId !== threadId || previous.threadId === undefined || previous.threadId !== threadId)
    return "thread";
  // Another proxy copy (or this one) parked the chat's latest turn elsewhere.
  if (threadParkSession(threadId) !== source.sessionId) return "stale-park";
  // The request's account and the chat's pin now: a fork never crosses accounts.
  if (account.name !== source.account.name || !pinMatches(threadId, source)) return "account";
  if (source.model !== request.model) return "model";
  if (source.effort !== resolveEffort(request)) return "effort";
  if (source.instructions !== request.instructions) return "instructions";
  if (source.agentIdentity !== request.agentIdentity) return "agent-identity";
  if (source.toolSignature !== toolSignature(request)) return "tools";
  return undefined;
}

/** What can change while the transcript is read: checked again after the await. */
function movedBlock(source: ClaudeWorker, threadId: string): DroppedAnswerReason | undefined {
  if (source.isClosed()) return "source-closed";
  if (threadParkSession(threadId) !== source.sessionId) return "stale-park";
  if (!pinMatches(threadId, source)) return "account";
  return undefined;
}

type DroppedFork = { source: ClaudeWorker; delta: ResponseInputItem[]; checkpoint: string; bytes: number };

/** The client left while its dropped answer was decided: nothing more runs for it. */
class ClientAborted extends Error {
  constructor() {
    super("The client disconnected while its dropped answer was decided");
  }
}

/**
 * The chat's newest park, when this request extends its history without its last answer:
 * Codex dropped that answer because a steer arrived while the request ran. The fork
 * resumes the park's session at the kept answer (dropped-answer.ts) and sends what came
 * after it. One line per decision. A static reason (forkBlock) keeps the park. Past it,
 * the drop is reserved before the first await: here (pendingDrops, the park out of
 * idleWorkers, no prediction or keepwarm fork of it) and in the shared database, where
 * one transaction checks that no turn claims the chat or the source, records the
 * reservation and retires the source's stored row. A failed or refused reservation
 * replays in full. It is released in the finally (or when the client leaves), it is never
 * relied on past its expiry, and the park is retired whatever is decided: closed as
 * dropped-answer. A fallback is left to the full replay (`stop`).
 */
async function claimDroppedAnswer(
  request: ResponsesRequest,
  turn: TurnContext & { threadId: string },
  account: Account,
): Promise<DroppedFork | "stop" | "aborted" | undefined> {
  const threadId = turn.threadId;
  // Another request of the chat is deciding: this one replays in full, with no line.
  if (pendingDrops.has(threadId)) return undefined;
  const input = inputItems(request);
  // Only the newest park can hold the answer just dropped; an older one never decides.
  const source = [...idleWorkers].reverse().find((worker) => worker.threadId === threadId);
  if (!source) return undefined;
  if (input.length <= source.seenCount || prefixHash(input, source.seenCount) !== source.prefixHash) return undefined;
  const after = input.slice(source.seenCount);
  // A history that does echo the answer is a normal continuation, not a dropped one.
  if (conversationDelta(after, source.lastTurn)) return undefined;
  const owner = turn.requestId;
  const signal = turn.signal;
  let reserved = false;
  let released = false;
  let decided = false;
  let expiresAt = 0;
  // The transcript's size once read; null for a decision made before that.
  let bytes: number | null = null;
  const release = () => {
    if (!reserved || released) return;
    released = true;
    pendingDrops.delete(threadId);
    try {
      releaseDrop(threadId, owner);
    } catch (error) {
      // It expires by itself (reserveMs).
      console.error("Unable to release the dropped answer's reservation:", (error as Error).message);
    }
  };
  const decide = (outcome: "fork" | "fallback", detail: { reason?: DroppedAnswerReason; checkpoint?: string }) => {
    decided = true;
    recordWorkerEvent({
      kind: "dropped-answer",
      ts: Date.now(),
      worker: source.workerId,
      thread: threadId,
      session: source.sessionId,
      request: turn.requestId,
      outcome,
      ...detail,
      bytes,
    });
    if (reserved) source.close("dropped-answer");
  };
  const fallback = (reason: DroppedAnswerReason, checkpoint?: string): "stop" => {
    decide("fallback", { reason, checkpoint });
    return "stop";
  };
  try {
    const blocked = forkBlock(source, request, threadId, after, account);
    if (blocked) return fallback(blocked);
    // The reservation, all before the first await.
    pendingDrops.set(threadId, source.sessionId);
    reserved = true;
    idleWorkers.delete(source);
    source.reserve();
    // No composer prediction may fork the source from now on.
    recordForkSource(threadId, undefined);
    retireForkSourcesOf(source.sessionId);
    let held: DropReservation;
    try {
      droppedAnswerTestHooks.beforeReserve?.();
      const now = Date.now();
      expiresAt = now + reserveMs();
      held = reserveDrop(threadId, source.sessionId, owner, reserveMs(), now);
    } catch (error) {
      console.error("Unable to reserve the dropped answer:", (error as Error).message);
      return fallback("reservation-failed");
    }
    // A turn continues the chat or the source now, or another copy is deciding the chat.
    if (held !== "reserved") return fallback("chat-claimed");
    if (signal?.aborted) {
      fallback("client-aborted");
      return "aborted";
    }
    signal?.addEventListener("abort", release, { once: true });
    const evidence = await readTranscriptEvidence(source.sessionId, droppedAnswerMaxBytes(), droppedAnswerTestHooks.duringRead);
    bytes = evidence.bytes;
    const hook = droppedAnswerTestHooks.afterRead?.(source);
    if (hook) await hook;
    if (signal?.aborted) {
      fallback("client-aborted");
      return "aborted";
    }
    const moved = movedBlock(source, threadId);
    if (moved) return fallback(moved);
    const previous = source.previousPark!;
    // Implied by the current park's prefix (a hash collision aside); kept so any doubt replays in full.
    const delta =
      prefixHash(input, previous.seenCount) === previous.prefixHash
        ? conversationDelta(input.slice(previous.seenCount), previous.lastTurn)
        : undefined;
    if (!delta) return fallback("prev-prefix");
    if (!evidence.ok) return fallback(evidence.reason);
    // Two accepted calls in one run: which one the transcript's answer is cannot be told.
    if (previous.answerIds.length > 1) return fallback("answer-ambiguous");
    const point = forkPoint(evidence.checkpoints, previous.answerIds[0], previous.rawAnswer, evidence.parents, evidence.kinds);
    if ("reason" in point) return fallback(point.reason, point.checkpoint);
    // Other copies ignore the reservation once it expires: never fork on an expired one.
    if (Date.now() >= expiresAt) return fallback("reservation-expired", point.checkpoint);
    decide("fork", { checkpoint: point.checkpoint });
    return { source, delta, checkpoint: point.checkpoint, bytes: evidence.bytes };
  } catch (error) {
    console.error("Dropped-answer fork check failed:", (error as Error).message);
    if (!decided) return fallback("fork-check-error");
    return "stop";
  } finally {
    signal?.removeEventListener("abort", release);
    if (reserved) {
      release();
      droppedAnswerTestHooks.afterRelease?.();
    }
  }
}

/** A string input is shorthand for one user message; later turns send arrays. */
function inputItems(request: ResponsesRequest): ResponseInputItem[] {
  return typeof request.input === "string"
    ? [{ role: "user", content: request.input }]
    : request.input;
}

const sha256 = (value: string) =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");

/** Exported for tests: the key stored sessions are found by. */
export function sessionKey(request: ResponsesRequest): SessionKey {
  const instructions = request.instructions ?? "";
  return {
    model: request.model,
    effort: resolveEffort(request) ?? "",
    // Unnamed chats keep their existing hash, so their stored sessions still resume.
    instructionsHash: sha256(
      request.agentIdentity ? `${request.agentIdentity}\n\n${instructions}` : instructions,
    ),
    toolsHash: sha256(toolSignature(request)),
  };
}

/** A persisted session whose history this request extends; its process is gone. With the
 * switch on, runClaudeTurn claims it before the spawn (a retired or reserved one replays). */
function findStoredSession(
  request: ResponsesRequest,
): { resumeFrom: string; delta: ResponseInputItem[] } | undefined {
  const input = inputItems(request);
  let candidates;
  try {
    candidates = findSessions(sessionKey(request), input.length);
  } catch (error) {
    console.error("Unable to read Claude sessions:", (error as Error).message);
    return undefined;
  }
  const hashes = prefixHashes(
    input,
    candidates.map((session) => session.seenCount),
  );
  for (const session of candidates) {
    if (hashes.get(session.seenCount) !== session.prefixHash) continue;
    const delta = conversationDelta(input.slice(session.seenCount), {
      text: session.lastText,
      callIds: new Set(session.lastCallIds),
    });
    if (delta) return { resumeFrom: session.sessionId, delta };
  }
  return undefined;
}

/** A live worker or a stored session that this request's history extends. */
type Continuation = {
  request: ResponsesRequest;
  delta: ResponseInputItem[];
  resumeFrom: string;
  worker?: ClaudeWorker;
  /** A dropped-answer fork: resume at its checkpoint, never at the latest one. */
  fork?: DroppedFork;
};

/**
 * Tries each form of the request in order; live workers win over stored sessions.
 * Synchronous, as at 570bf29: nothing else runs between the lookup and the spawn.
 */
function findContinuation(
  requests: Iterable<ResponsesRequest>,
  account: Account | undefined,
  claim: Claim | undefined,
): Continuation | undefined {
  for (const request of requests) {
    const live = claimWorker(request, account, claim);
    if (live)
      return { request, ...live, resumeFrom: live.worker.sessionId };
    const stored = findStoredSession(request);
    if (stored) return { request, ...stored };
  }
  return undefined;
}

/** With the switch on and no continuation: a fork after a dropped answer (one chat, one
 * account only). "aborted": the client left while it was decided. */
async function findDroppedFork(
  requests: Iterable<ResponsesRequest>,
  account: Account,
  turn: TurnContext & { threadId: string },
): Promise<Continuation | "aborted" | undefined> {
  for (const request of requests) {
    const dropped = await claimDroppedAnswer(request, turn, account);
    if (dropped === "stop" || dropped === "aborted") return dropped === "aborted" ? dropped : undefined;
    if (dropped) return { request, delta: dropped.delta, resumeFrom: dropped.source.sessionId, fork: dropped };
  }
  return undefined;
}

/** The first account with quota left, or the one whose limit resets soonest. */
const availableAccount = (): Account => pickAccount() ?? soonestAccount();

/**
 * The account to replay on when `account` can no longer serve requests, or
 * undefined when the error should stand because none is left.
 */
function failoverAccount(
  requestId: string,
  account: Account | undefined,
  category: string,
): Account | undefined {
  if (!account || !isUnavailable(account)) return undefined;
  const next = pickAccount();
  if (!next) return undefined;
  recordFailure({
    event: "failover",
    requestId,
    account: account.name,
    nextAccount: next.name,
    category,
  });
  console.error(`Switching Claude account ${account.name} -> ${next.name}`);
  return next;
}

/** Close idle workers; their sessions stay resumable. Used on shutdown and in tests. */
export function closeIdleWorkers(): void {
  for (const worker of [...idleWorkers]) worker.close("shutdown");
}

function toolSignature(request: ResponsesRequest): string {
  // Only the base registry: tools loaded later arrive as conversation items.
  return stableJson(toolDescriptors(request.tools ?? []));
}

export {
  estimateRequestTokens,
  estimateVisibleTokens,
  IMAGE_TOKEN_ESTIMATE,
} from "./budget";

type StructuredOutput = NonNullable<ClaudeResult["structured_output"]>;

function resultErrorText(result: ClaudeResult): string {
  return [result.result, ...(result.errors ?? [])].filter((text) => typeof text === "string").join("\n");
}

class ClaudeFailure extends Error {
  constructor(result: ClaudeResult) {
    super(resultErrorText(result) || "Claude CLI returned an error");
    this.status = result.api_error_status;
  }
  readonly status: number | null | undefined;
}

function errorCategory(error: unknown): string {
  return failureCategory(error instanceof ClaudeFailure ? error.status : undefined, String(error));
}

// Answers that came from a real StructuredOutput call. Everything else (the
// plain-text JSON fallback, or any future path) counts as fallback, so the native
// guard never converts it (review r1 F1; allow-list per pntcf r2 Bacon L1).
const viaStructuredOutput = new WeakSet<StructuredOutput>();

/** True unless the answer was parsed from a StructuredOutput call. */
export function cameViaFallback(answer: StructuredOutput): boolean {
  return !viaStructuredOutput.has(answer);
}

export function parseStructuredOutput(result: ClaudeResult): StructuredOutput {
  if (result.is_error)
    throw new ClaudeFailure(result);
  let structured: ClaudeResult["structured_output"];
  try {
    structured =
      result.structured_output ??
      (JSON.parse(result.result ?? "{}") as ClaudeResult["structured_output"]);
  } catch {}
  if (
    !structured ||
    typeof structured.text !== "string" ||
    !Array.isArray(structured.tool_calls)
  )
    throw new Error("Claude CLI returned invalid structured output");
  if (result.structured_output) viaStructuredOutput.add(structured);
  return structured;
}

const inFlight = new Map<string, number>();

/** Threads with a request running in this process (not the other handoff slot's). */
export function threadsInFlight(): ReadonlySet<string> {
  return new Set(inFlight.keys());
}

/** Fresh, nonpersistent transport for bounded server-owned ruling requests. */
export async function runIsolatedClaude(request: ResponsesRequest, signal: AbortSignal): Promise<ProxyOutput> {
  signal.throwIfAborted();
  const worker = new ClaudeWorker(request, availableAccount(), undefined, undefined, true);
  const abort = () => worker.cancelIsolated();
  signal.addEventListener("abort", abort, { once: true });
  let prepared: Awaited<ReturnType<typeof prepareClaudePrompt>> | undefined;
  try {
    prepared = await prepareClaudePrompt(conversationRequest(request));
    signal.throwIfAborted();
    const turn: TurnContext = { requestId: crypto.randomUUID(), tally: newTally() };
    const result = await worker.run(prepared.content, turn, 1);
    signal.throwIfAborted();
    const output = parseStructuredOutput(result);
    // Strip a model-supplied `native` marker, as the main path does (pntcf r2 Bacon L3).
    // Spread first, as ed7256a did, so a null element stays harmless (Hypatia-pntcf2-r1 H3).
    return { text: "", toolCalls: output.tool_calls.map(call => {
      const { native: _dropped, ...rest } = { ...call } as typeof call & { native?: unknown };
      return { ...rest, callId: `call_${crypto.randomUUID().replaceAll("-", "")}` };
    }), usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  } finally {
    signal.removeEventListener("abort", abort);
    await prepared?.cleanup();
    worker.cancelIsolated();
  }
}

export async function runClaude(
  request: ResponsesRequest,
  // One per Codex HTTP request; perpetual passes the same one to every lookup hop.
  text?: TextLatch,
  /** The client's request: only a pending dropped-answer decision listens to it. */
  signal?: AbortSignal,
): Promise<ProxyOutput> {
  // Resolved per call, so a name changed between turns applies on the next one.
  request = withAgentIdentity(request);
  const threadId =
    typeof request.prompt_cache_key === "string"
      ? request.prompt_cache_key
      : undefined;
  if (!threadId) return runClaudeRequest(request, undefined, text, signal);
  inFlight.set(threadId, (inFlight.get(threadId) ?? 0) + 1);
  // The shared mark lets the pin API in the other handoff slot see this turn.
  // A failed mark never fails the turn; this copy's own map still covers it.
  try {
    markThreadInFlight(threadId, 1);
  } catch (cause) {
    console.error("Unable to mark the turn in flight for other proxy copies:", (cause as Error).message);
  }
  try {
    return await runClaudeRequest(request, threadId, text, signal);
  } finally {
    const left = (inFlight.get(threadId) ?? 1) - 1;
    if (left > 0) inFlight.set(threadId, left);
    else inFlight.delete(threadId);
    // A failed start write is queued too, so every start needs its matching end.
    try {
      markThreadInFlight(threadId, -1);
    } catch (cause) {
      console.error("Unable to clear the turn's in-flight mark:", (cause as Error).message);
    }
  }
}

async function runClaudeRequest(
  request: ResponsesRequest,
  threadId: string | undefined,
  text: TextLatch | undefined,
  signal?: AbortSignal,
): Promise<ProxyOutput> {
  const requestId = crypto.randomUUID();
  const checkpoints = new Map<string, string | undefined>();
  // One Codex request's nudge caps, kept across failovers to other accounts.
  const nudges = newNudgeState(text);
  // Every worker turn of the request, failovers included, adds to one tally.
  const tally = newTally();
  // The request's one dropped-answer fork, across its account retries.
  const drop: DropState = { phase: "none" };
  for (;;) {
    const claim: Claim | undefined = droppedAnswerForkOn()
      ? { holder: `${requestId}:${crypto.randomUUID()}`, threadId }
      : undefined;
    const turn: TurnContext = { requestId, threadId, tally, text: nudges.text, drop, claim, signal };
    let output: ProxyOutput;
    try {
      output = await runClaudeTurn(request, turn, checkpoints, nudges);
    } catch (error) {
      // Corrections can also fail authentication or hit quota; replay before any tool calls are returned.
      const next = failoverAccount(requestId, turn.account, errorCategory(error));
      if (drop.phase === "forked") {
        // The fork's turn failed after its run (a correction): one line, then the one full
        // replay, on the next account or (healthy) this one, never a second search.
        abandonFork(turn, next ? "fork-failed-failover" : "fork-failed-error", next ? "account" : "correction");
        if (next || !(turn.account && isUnavailable(turn.account))) continue;
      } else if (next) continue;
      recordFailure({ event: "request_failed", requestId, account: turn.account?.name,
        category: errorCategory(error) });
      throw error;
    } finally {
      // Success, throw or abort: this attempt continues nothing any more.
      if (claim)
        try {
          releaseClaims(claim.holder);
        } catch (error) {
          // It expires by itself (reserveMs).
          console.error("Unable to release the turn's claims:", (error as Error).message);
        }
    }
    if (threadId && turn.account) {
      try {
        pinThreadAccount(threadId, turn.account.name, turn.pinnedAccount, turn.pinnedGeneration);
      } catch (error) {
        // Persistence failure must not discard an already completed response.
        console.error("Unable to save thread account:", (error as Error).message);
      }
    }
    return { ...output, account: turn.account?.name, realUsage: realUsage(tally) };
  }
}

async function runClaudeTurn(
  original: ResponsesRequest,
  turn: TurnContext,
  checkpoints: Map<string, string | undefined>,
  nudges: NudgeState,
): Promise<ProxyOutput> {
  validateCompactionItems(original);
  // Read from SQLite at every turn start; nothing caches pins, so an API edit applies here.
  const pin = turn.threadId
    ? threadPin(turn.threadId) ??
      (claimThreadAccount(turn.threadId, availableAccount().name), threadPin(turn.threadId))
    : undefined;
  if (turn.threadId && !pin) throw new Error("Unable to record the thread's Claude account");
  const pinnedName = pin?.account;
  turn.pinnedAccount = pinnedName;
  turn.pinnedGeneration = pin?.generation;
  const pinned = listAccounts().find((account) => account.name === pinnedName);
  const account = pinned && !isUnavailable(pinned) ? pinned : availableAccount();

  const normalized = normalizeContext(original);
  const drop = turn.drop ?? (turn.drop = { phase: "none" });
  const forms = new Set([normalized, original]);
  const searchAccount = turn.threadId ? account : undefined;
  // Existing sessions must keep the exact prefix they were originally sent.
  // After an abandoned fork, the request's one full replay: no continuation at all.
  let found = drop.phase === "abandoned" ? undefined : findContinuation(forms, searchAccount, turn.claim);
  // With the switch on, a stored session is claimed right before its spawn: one that
  // another copy retired or reserved since the lookup replays in full.
  if (found && !found.worker && turn.claim && !takeClaim(turn.claim, found.resumeFrom, true)) {
    console.error(`Stored session ${found.resumeFrom} was retired or reserved before its resume; replaying in full`);
    found = undefined;
  }
  if (!found && turn.claim && searchAccount && turn.threadId && drop.phase !== "abandoned") {
    const dropped = await findDroppedFork(forms, searchAccount, { ...turn, threadId: turn.threadId });
    if (dropped === "aborted") throw new ClientAborted();
    found = dropped;
  }
  const request = found?.request ?? normalized;
  let delta = found?.delta;
  let resumeFrom = found?.resumeFrom;
  // A dropped-answer fork never moves to another account: a failover replays in full.
  const fork = found?.fork;
  const forkAt = fork?.checkpoint;
  // A fork, or a live turn on one: a failover never resumes it (it holds its source's
  // prompt and drops call ids a resumed child would not know).
  const forkLineage = fork !== undefined || found?.worker?.forkOrigin !== undefined;
  const replaying = resumeFrom !== undefined && checkpoints.has(resumeFrom);
  // The kept answer's checkpoint, never the latest one (the dropped answer's).
  if (forkAt && resumeFrom) checkpoints.set(resumeFrom, forkAt);
  // Capture before this turn can append a rejected answer to the transcript.
  if (resumeFrom && !checkpoints.has(resumeFrom))
    checkpoints.set(resumeFrom, resumeCheckpoint(resumeFrom));
  const resumeAt = resumeFrom ? checkpoints.get(resumeFrom) : undefined;
  if (replaying && resumeFrom && !resumeAt && !found?.worker) {
    delta = undefined;
    resumeFrom = undefined;
  }
  if (fork && forkAt && turn.threadId) {
    drop.phase = "forked";
    drop.fork = { worker: "unlaunched", thread: turn.threadId, session: fork.source.sessionId, checkpoint: forkAt, bytes: fork.bytes };
  }
  /** The fork still serves this turn: no full replay has replaced it. */
  const forking = () => drop.phase === "forked";
  /** The fork's run failed: one fork-failed line with the source's bytes (abandonFork), so
   * forks are not overcounted. The phase is then final, so a second line cannot follow. */
  const forkFailed = (reason: DroppedAnswerReason, stage: ForkFailedStage = "run") => abandonFork(turn, reason, stage);
  // Estimated tokens of the last full-history prompt, to rescale after a rejection.
  let replaySent = 0;
  /** The whole conversation for a fresh worker, shortened to fit Claude's window. */
  const replayPrompt = (budget = replayBudget(request.model)) => {
    const fitted = fitReplay(request, budget);
    replaySent = fitted.tokens;
    if (fitted.elided)
      console.error(
        `Elided ${fitted.elided} older tool output(s) to fit a replay into ~${fitted.tokens} estimated tokens${fitted.fits ? "" : " (still over budget)"}`,
      );
    if (fitted.omitted)
      console.error(
        `Compaction left out the ${fitted.omitted} oldest item(s) to fit ~${fitted.tokens} estimated tokens${fitted.fits ? "" : " (still over budget)"}`,
      );
    return prepareClaudePrompt(conversationRequest(fitted.request));
  };
  let worker: ClaudeWorker;
  let prepared: Awaited<ReturnType<typeof prepareClaudePrompt>>;
  if (fork && delta) {
    // From the decision to the prepared prompt, in one scope: a failure here closes the
    // fork's worker and makes the one full replay, before any run.
    let launched: ClaudeWorker | undefined;
    try {
      droppedAnswerTestHooks.beforeForkLaunch?.();
      // A fork runs on its source's account with its source's launch prompt: the prompt a
      // replay would build can differ (a first input that held only context, request.ts).
      launched = new ClaudeWorker(request, fork.source.account, resumeFrom, resumeAt, false, {
        prompt: fork.source.launchPrompt,
        droppedCallIds: fork.source.lastTurn.callIds,
      });
      if (drop.fork) drop.fork.worker = launched.workerId;
      droppedAnswerTestHooks.beforeForkPrepare?.();
      prepared = await prepareClaudePrompt(deltaRequest(request, delta));
      worker = launched;
    } catch (error) {
      console.error("Dropped-answer fork failed before its run:", (error as Error).message);
      launched?.close("error");
      forkFailed("fork-failed-error", "launch");
      delta = undefined;
      resumeFrom = undefined;
      worker = new ClaudeWorker(request, fork.source.account);
      prepared = await replayPrompt();
    }
  } else {
    worker = found?.worker ?? new ClaudeWorker(request, account, resumeFrom, resumeAt);
    prepared = delta
      ? await prepareClaudePrompt(deltaRequest(request, delta))
      : await replayPrompt();
  }
  let shrunk = false;
  const replayWorker = async (next: Account): Promise<ClaudeWorker> => {
    // Without a checkpoint, resuming could include the rejected answer; a
    // dropped-answer fork (or a turn on one) never crosses accounts.
    if (resumeFrom && (!resumeAt || forkLineage)) {
      forkFailed("fork-failed-failover");
      await prepared.cleanup();
      prepared = await replayPrompt();
      delta = undefined;
      resumeFrom = undefined;
    }
    return new ClaudeWorker(request, next, resumeFrom, resumeAt);
  };
  /** The fork's run failed on a healthy account: the one full replay, on the same account. */
  const replayFork = async (): Promise<void> => {
    worker.close("error");
    forkFailed("fork-failed-error");
    await prepared.cleanup();
    prepared = await replayPrompt();
    delta = undefined;
    resumeFrom = undefined;
    worker = new ClaudeWorker(request, worker.account);
  };
  const structuredOk = (result: ClaudeResult): boolean => {
    try {
      parseStructuredOutput(result);
      return true;
    } catch {
      return false;
    }
  };
  let structured: StructuredOutput;
  try {
    let result: ClaudeResult;
    for (let attempt = 1; ; attempt++) {
      try {
        result = await worker.run(prepared.content, turn, attempt);
      } catch (error) {
        // Closed first, as before telemetry; the failover event below records a replay.
        worker.close("error");
        const next = failoverAccount(
          turn.requestId,
          worker.account,
          errorCategory(error),
        );
        if (next) {
          worker.noteFailover(next);
          worker = await replayWorker(next);
          continue;
        }
        if (isUnavailable(worker.account) || !delta) {
          // No account left: the fork's own run failed, so its line names the run stage.
          forkFailed("fork-failed-error");
          throw error;
        }
        // Missing or unusable transcripts get one full-history fallback.
        forkFailed("fork-failed-error");
        await prepared.cleanup();
        prepared = await replayPrompt();
        delta = undefined;
        resumeFrom = undefined;
        worker = new ClaudeWorker(request, worker.account);
        continue;
      }
      if (!result.is_error) {
        // A fork's output that is not structured gets the full replay, never a 502.
        if (forking() && !structuredOk(result)) {
          await replayFork();
          continue;
        }
        break;
      }
      const tooLong = shrunk ? undefined : promptTooLong(resultErrorText(result));
      if (tooLong) {
        // The estimate was optimistic (or a resumed session outgrew Claude's
        // window): replay once more with the error's own sizes as the scale.
        // A fork's too-long is the fork's own: the full replay keeps its one shrink.
        if (!forking()) shrunk = true;
        worker.close("prompt-too-long");
        forkFailed("fork-failed-too-long");
        await prepared.cleanup();
        const sent = delta ? replayTokens(request) : replaySent;
        prepared = await replayPrompt(retryBudget(sent, tooLong, request.model));
        delta = undefined;
        resumeFrom = undefined;
        worker = new ClaudeWorker(request, worker.account);
        continue;
      }
      const next = failoverAccount(
        turn.requestId,
        worker.account,
        failureCategory(result.api_error_status, resultErrorText(result)),
      );
      if (!next) {
        // A resolved error (a refused resume) on a healthy account: replay the fork in full.
        if (forking()) {
          await replayFork();
          continue;
        }
        break;
      }
      worker.close("failover");
      worker.noteFailover(next);
      // Keep the original checkpoint and delta across every rejected account.
      worker = await replayWorker(next);
    }
    structured = parseStructuredOutput(result);
  } catch (error) {
    worker.close("error");
    throw error;
  } finally {
    await prepared.cleanup();
  }

  // Tool names are validated here instead of by a schema enum (see
  // outputSchema).
  const descriptors = new Map(
    toolDescriptors(requestTools(request)).map((tool) => [tool.proxyName, tool] as const),
  );
  const allowedTools = new Set(descriptors.keys());
  const compaction = isCompactionRequest(request);
  // A compaction turn wants no tool calls at all, so a native call there is not nudged.
  const native = compaction ? undefined : new NativeToolGuard(descriptors, worker.sessionId, nudges, turn.threadId);
  if (compaction)
    return await compactionOutput(worker, request, turn, structured, native);

  structured = await corrected(worker, turn, structured, (output) => {
    const unknown = output.tool_calls
      .map((call) => call.name)
      .filter((name) => !allowedTools.has(name));
    if (unknown.length > 0)
      return {
        message: `<tool_error>\nNo tool calls were executed. Unknown tool name(s): ${unknown.join(", ")}. Use only exact names from <available_tools> or tools loaded by tool search, formatted namespace.name for namespaced tools. Reply again with the corrected text and tool_calls.\n</tool_error>`,
        failure: `Claude CLI requested unavailable tool: ${unknown[0]}`,
      };
    // A gpt/codex spawn_agent while Codex weekly is at or over its cap is answered
    // here, never sent to Codex (codex-cap.ts).
    return codexSpawnCorrection(request, output.tool_calls, turn.threadId);
  }, native);
  noteAgentCodexStarts(request, structured.tool_calls, turn.threadId);
  // Measured only (a blocking check is a follow-up): the text goes out unchanged.
  noteThirdPerson(structured.text, worker.sessionId);

  // Only the guard's own verdict marks a call converted; nothing the model wrote can.
  // A `native` field the model wrote is dropped, as 147d952 did; it is never read.
  const toolCalls = structured.tool_calls.map((call) => {
    const { native: _dropped, ...rest } = call as typeof call & { native?: unknown };
    return {
      ...rest,
      callId: `${isConvertedCall(call) ? CONVERTED_CALL_PREFIX : "call_"}${crypto.randomUUID().replaceAll("-", "")}`,
    };
  });
  // Normalize before parking so Codex's echo of this turn matches lastTurn.text.
  // rawAnswer (the transcript's own text, which prediction forks look up) is left as
  // the model wrote it.
  const repair = repairLiteralNewlines(structured.text);
  if (repair.repaired > 0)
    console.log(JSON.stringify({ textNewlinesRepaired: repair.repaired, threadId: turn.threadId }));
  const text = normalizeVisualizeReferences(repair.text);
  worker.park(inputItems(request), {
    text,
    callIds: new Set(toolCalls.map((call) => call.callId)),
  });
  return {
    text,
    toolCalls,
    usage: visibleUsage(request, text + JSON.stringify(toolCalls)),
  };
}

/** A follow-up asking the worker to fix its answer, and the error if it never does. */
type Correction = { message: string; failure: string };

/**
 * Sends corrections to the same worker, which keeps its prompt cache, until
 * `check` accepts the answer. The worker is closed if it never does. A native call
 * of a Codex tool is corrected first, by `native`, which bounds its own nudges, so
 * they do not use MAX_CORRECTIONS.
 */
async function corrected(
  worker: ClaudeWorker,
  turn: TurnContext,
  structured: StructuredOutput,
  check: (output: StructuredOutput) => Correction | undefined | Promise<Correction | undefined>,
  native?: NativeToolGuard,
): Promise<StructuredOutput> {
  try {
    let retries = 0;
    for (let attempt = 2; ; attempt++) {
      const verdict = native?.check(
        worker.nativeToolUses,
        structured.tool_calls,
        structured.text,
        cameViaFallback(structured),
      );
      // Decided: the native calls (and their arguments) are not needed again.
      worker.nativeToolUses = [];
      // Converted native calls run as if the model had returned them, in the order it
      // made them (only an answer with no tool_calls of its own converts); the checks
      // below see them too.
      if (verdict?.converted)
        structured = { ...structured, tool_calls: [...structured.tool_calls, ...verdict.converted] };
      const nudge = verdict?.nudge;
      const correction = nudge === undefined ? await check(structured) : undefined;
      if (nudge === undefined && !correction) return structured;
      if (correction && retries++ >= MAX_CORRECTIONS) throw new Error(correction.failure);
      const result = await worker.run(
        [{ type: "text", text: nudge ?? correction!.message }],
        turn,
        attempt,
      );
      structured = parseStructuredOutput(result);
    }
  } catch (error) {
    worker.close("correction-failed");
    throw error;
  }
}

/**
 * Claude Code's usage includes its private system prompt, native tool schemas,
 * plugins, MCP definitions, and cache activity. Reporting that hidden runtime
 * overhead makes Codex believe its own conversation exceeds the context window,
 * so only the request and output content Codex can retain or compact counts.
 */
function visibleUsage(
  request: ResponsesRequest,
  output: string,
): ProxyOutput["usage"] {
  const inputTokens = estimateRequestTokens(request);
  const outputTokens = estimateVisibleTokens(output);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

/**
 * Answers Codex remote compaction (v2), which a task on the built-in openai
 * provider uses instead of local summarization. Codex requires exactly one
 * `compaction` item back; the summary rides in it and is expanded when the
 * compacted history returns (see request.ts).
 */
async function compactionOutput(
  worker: ClaudeWorker,
  request: ResponsesRequest,
  turn: TurnContext,
  structured: StructuredOutput,
  native: NativeToolGuard | undefined,
): Promise<ProxyOutput> {
  const { text } = await corrected(worker, turn, structured, (output) =>
    output.tool_calls.length > 0 || !output.text.trim()
      ? COMPACTION_CORRECTION
      : undefined,
  native);
  // The summary replaces this history, so no later request can extend this worker.
  worker.close("compacted");
  return {
    text: "",
    toolCalls: [],
    compaction: text,
    usage: visibleUsage(request, text),
  };
}
