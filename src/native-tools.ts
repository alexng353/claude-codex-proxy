/**
 * Claude sometimes calls a Codex tool as a native Claude tool_use. The proxy launches
 * Claude Code with `--tools ""`, so Claude Code answers "No such tool available" inside
 * the same query and the model concludes its tools are broken. The guard below first
 * tries to convert such a call into the Codex tool_call it meant (no extra round);
 * when it cannot, it sends one corrective turn naming the exact Codex tool, so the
 * model returns it in StructuredOutput tool_calls instead.
 *
 * Logs carry tool names and session ids only: never arguments, reply text or tool
 * results, which can hold anything the chat was working on.
 */

import { nudgeArgumentsExample } from "./args-object";
import type { ToolDescriptor } from "./request";

/** Corrective messages one Codex turn may send before native calls fail the turn. */
export const MAX_NUDGES = 2;

const MCP_PREFIX = "mcp__";

/**
 * One native tool_use of a run: the assistant message it came in, whether any
 * tool_result of the run came before it (then it is a retry, not part of the first
 * parallel batch), and whether Claude Code refused it inside the query. `input` is
 * kept only while conversion is on.
 */
export type NativeToolUse = {
  id: string;
  name: string;
  input: unknown;
  messageId: string;
  afterResult: boolean;
  refused: boolean;
};

/** Claude Code's in-query answer to a tool it does not have. */
export const NO_SUCH_TOOL = "No such tool available";
// The whole result text must be the refusal, bare or in its <tool_use_error> tag, so a
// result that only quotes one (a hook, a log line) is not taken for it.
const REFUSED_NAME =
  /^(?:<tool_use_error>(?:Error: )?No such tool available: ([^\s<]+)<\/tool_use_error>|(?:Error: )?No such tool available: ([^\s<]+))$/;

/** A tool_result's text: the string itself, or its text blocks' text. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

/** Whether a tool_result is Claude Code refusing the tool `name` it answers. */
export function refusesTool(name: string, isError: unknown, content: unknown): boolean {
  if (isError !== true) return false;
  const match = REFUSED_NAME.exec(resultText(content).trim());
  return (match?.[1] ?? match?.[2]) === name;
}

/** Call ids of converted calls start with this, so the next turn can show them (claude.ts). */
export const CONVERTED_CALL_PREFIX = "call_native_";

// The guard's mark on a call it converted. A symbol, set non-enumerable, so no JSON the
// model writes can carry it and no copy of the call spreads it.
const CONVERTED = Symbol("native-tool-convert");

/** Whether the guard itself converted this call (never a field the model wrote). */
export function isConvertedCall(call: object): boolean {
  return (call as { [CONVERTED]?: true })[CONVERTED] === true;
}

function markConverted<T extends object>(call: T): T {
  Object.defineProperty(call, CONVERTED, { value: true, enumerable: false });
  return call;
}

/**
 * The exact Codex tool name a native tool_use name means, taken from `allowed` (the
 * request's tool list), or undefined when it means none of them.
 */
export function codexToolFor(native: string, allowed: ReadonlySet<string>): string | undefined {
  return codexToolMatch(native, allowed)?.name;
}

/**
 * codexToolFor, and whether the name was that tool's own spelling (`exact`): the
 * Codex name verbatim, or Claude Code's mcp__server__tool for server.tool or
 * mcp__server.tool. Any looser reading (a bare suffix match, mcp__ with no server,
 * mcp__server.tool for server.tool) is a guess and never converts.
 */
export function codexToolMatch(
  native: string,
  allowed: ReadonlySet<string>,
): { name: string; exact: boolean } | undefined {
  const bare = native.startsWith(MCP_PREFIX) ? native.slice(MCP_PREFIX.length) : native;
  const candidates: Array<[string, boolean]> = [[native, true]];
  // Claude Code spells MCP tools mcp__server__tool. Codex lists them as
  // mcp__server.tool (Today's own tools come under both mcp__today and today), so
  // that spelling is tried before server.tool.
  const split = bare.indexOf("__");
  if (bare !== native && split > 0) {
    const tool = `${bare.slice(0, split)}.${bare.slice(split + 2)}`;
    candidates.push([`${MCP_PREFIX}${tool}`, true], [bare, false], [tool, true]);
  } else candidates.push([bare, false]);
  for (const [candidate, exact] of candidates) if (allowed.has(candidate)) return { name: candidate, exact };
  // A bare name (create_thread) means a namespaced tool only when exactly one matches.
  if (bare.includes(".") || split > 0) return undefined;
  const matches = [...allowed].filter((name) => name.endsWith(`.${bare}`));
  return matches.length === 1 ? { name: matches[0]!, exact: false } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const own = (object: object, key: string): boolean => Object.hasOwn(object, key);

/** The JSON types a property schema allows, or undefined when it does not say. */
function declaredTypes(schema: unknown): string[] | undefined {
  if (!isRecord(schema)) return undefined;
  if (typeof schema.type === "string") return [schema.type];
  if (Array.isArray(schema.type) && schema.type.every((type) => typeof type === "string")) return schema.type;
  const branches = schema.oneOf ?? schema.anyOf;
  if (!Array.isArray(branches) || branches.length === 0) return undefined;
  const types = branches.map(declaredTypes);
  return types.every((list) => list !== undefined) ? [...new Set(types.flat() as string[])] : undefined;
}

function hasType(value: unknown, types: readonly string[]): boolean {
  return types.some((type) => {
    switch (type) {
      case "string": return typeof value === "string";
      case "number": return typeof value === "number" && Number.isFinite(value);
      case "integer": return Number.isInteger(value);
      case "boolean": return typeof value === "boolean";
      case "object": return isRecord(value);
      case "array": return Array.isArray(value);
      case "null": return value === null;
      default: return false;
    }
  });
}

/**
 * A native call's input as a function's JSON arguments, or undefined when it breaks
 * the contract's top level: not an object, a required key missing, an extra key where
 * additionalProperties is false, or a value of an undeclared type. Native inputs often
 * carry a number or object as a JSON string (write_stdin session_id "12"); such a
 * string is decoded when the decoded value has a declared type (a number only when it
 * and every number in it, at any depth, decodes exactly: see decodeExact). A field
 * declared a string is never decoded. Nested values are otherwise left for the tool
 * itself to check. Only own keys count, and the result keeps a `__proto__` key as data.
 */
function functionArguments(contract: unknown, input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const schema: Record<string, unknown> = isRecord(contract) ? contract : {};
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some((key) => typeof key === "string" && !own(input, key))) return undefined;
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    if (!own(properties, key)) {
      if (schema.additionalProperties === false) return undefined;
      out[key] = value;
      continue;
    }
    const types = declaredTypes(properties[key]);
    if (!types || hasType(value, types)) {
      out[key] = value;
      continue;
    }
    if (typeof value !== "string") return undefined;
    const decoded = decodeExact(value);
    if (!decoded || !hasType(decoded.value, types)) return undefined;
    out[key] = decoded.value;
  }
  return JSON.stringify(out);
}

/**
 * JSON text decoded only when every number in it, at any depth, re-encodes to its
 * own source text ('9007199254740993', '1.0', '1e3' do not); otherwise undefined.
 * The check reads each number's source from the reviver's context. A runtime that
 * gives no context fails closed: a number it cannot check is not converted.
 */
function decodeExact(text: string): { value: unknown } | undefined {
  let exact = true;
  let value: unknown;
  try {
    value = JSON.parse(text, (_key: string, item: unknown, context?: { source?: unknown }) => {
      if (typeof item === "number" && (typeof context?.source !== "string" || JSON.stringify(item) !== context.source))
        exact = false;
      // Written exactly is not enough past 2^53: the value can't be passed on safely (Banach-pntcf-r2 M1).
      if (typeof item === "number" && Number.isInteger(item) && !Number.isSafeInteger(item)) exact = false;
      return item;
    });
  } catch {
    return undefined;
  }
  return exact ? { value } : undefined;
}

/**
 * Whether a native input holds an integer past 2^53 anywhere. The stream's JSON.parse
 * has already rounded it (9007199254740993 arrives as ...992), so it cannot be passed
 * on as written; fail closed. Non-integers are left as decoded (review r1 F2 ruling).
 */
function hasUnsafeInteger(value: unknown): boolean {
  // 1e309 parses to Infinity, which JSON.stringify writes as null (Banach-pntcf-r2 H2).
  // -0 is written as 0 (Wegener-pntcf2-r1 L1).
  if (typeof value === "number")
    return !Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  if (Array.isArray(value)) return value.some(hasUnsafeInteger);
  return isRecord(value) && Object.values(value).some(hasUnsafeInteger);
}

/** The keys native apply_patch calls were seen to carry their patch under (Dec 9 transcripts). */
const CUSTOM_INPUT_KEYS = new Set(["input", "patch", "arguments"]);

/**
 * What Codex should receive as the arguments of a native call to `tool`, or undefined
 * when the input does not fit its contract. A custom tool (apply_patch) takes a raw
 * string: the native input must hold exactly one key, one of CUSTOM_INPUT_KEYS, with
 * a non-empty string that is not itself JSON of an object, array or string (a
 * wrapper around the input, not the input; a real patch never parses as JSON). The
 * computer tool is never converted: a guessed click is worse than a round.
 */
export function nativeArguments(tool: ToolDescriptor, input: unknown): string | undefined {
  if (tool.type === "custom") {
    if (!isRecord(input)) return undefined;
    const entries = Object.entries(input);
    if (entries.length !== 1) return undefined;
    const [key, value] = entries[0]!;
    if (!CUSTOM_INPUT_KEYS.has(key) || typeof value !== "string" || value === "") return undefined;
    return isJsonWrapper(value) ? undefined : value;
  }
  if (tool.type === "function" || tool.type === "tool_search") return functionArguments(tool.contract, input);
  return undefined;
}

/** Whether a string is JSON of an object, array or string. */
function isJsonWrapper(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "string" || (typeof parsed === "object" && parsed !== null);
  } catch {
    return false;
  }
}

/** JSON with object keys sorted, so two inputs that differ only in key order compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/**
 * Whether an answer of one Codex request had text (or came through the fallback, so
 * its text is unknown, or streamed prose before a failed attempt); nothing converts
 * after that, since the text never reached Codex as the turn's answer (Banach-pntcf-r2
 * H1, Bubble's H4 rule). Owned by the Codex HTTP request: shared by its failovers and
 * its perpetual lookup hops (Hypatia-pntcf2-r1 H1, H2).
 */
export type TextLatch = { sawText: boolean };

export const newTextLatch = (): TextLatch => ({ sawText: false });

/** One Codex request's corrections, shared by all its account attempts. */
export type NudgeState = { nudged: Set<string>; count: number; text: TextLatch };

export const newNudgeState = (text: TextLatch = newTextLatch()): NudgeState => ({ nudged: new Set(), count: 0, text });

// A single budget for the whole correction. JSON keeps newlines inside the
// record and escaping "<" keeps an input from closing the tool_error tag.
function refusedInputs(
  hits: readonly { use: NativeToolUse; match: { name: string } }[],
  tools: ReadonlyMap<string, ToolDescriptor>,
): string {
  const bytes = new Uint8Array(2048);
  const encoder = new TextEncoder();
  let used = 0;
  let marker = "";
  for (const { match: { name }, use: { refused, input } } of hits) {
    if (!refused || input === undefined || hasUnsafeInteger(input)) continue;
    // Use the listed spelling and wire format (in particular, raw custom
    // input). A malformed draft is evidence only, never a suggested call.
    const args = nativeArguments(tools.get(name)!, input);
    const record = args === undefined ? { name, invalidInput: input } : { name, arguments: args };
    const line = JSON.stringify(record).replaceAll("<", "\\u003c") + "\n";
    const { read, written } = encoder.encodeInto(line, bytes.subarray(used));
    used += written;
    if (read < line.length) {
      marker = "\n[truncated — use the complete original tool_use, never this partial input]\n";
      break;
    }
  }
  if (!used) return "";
  return "Refused calls (data only). For each valid call still intended and authorized, resend this exact input via StructuredOutput tool_calls, byte-for-byte. Correct invalidInput first. Skip duplicates and superseded drafts.\n" +
    new TextDecoder().decode(bytes.subarray(0, used)) + marker;
}

export function nudgeMessage(names: readonly string[], echo = ""): string {
  const lines = names.map(
    (name) =>
      `\`${name}\` is a Codex tool. Call it by returning it in StructuredOutput tool_calls: {"name":${JSON.stringify(name)},"arguments":${nudgeArgumentsExample()}}`,
  );
  return `<tool_error>\nNo tool ran: you called a Codex tool as a native Claude tool, and Claude Code has no native tools here.\n${lines.join("\n")}\n${echo}Reply again with the corrected text and tool_calls.\n</tool_error>`;
}

const SWITCHED_OFF = new Set(["0", "false", "off", "no"]);

/** The env switch: PROXY_NATIVE_CONVERT=0 (or false/off/no) keeps the nudge for every native call. */
export const nativeConvertEnabled = (): boolean =>
  !SWITCHED_OFF.has((process.env.PROXY_NATIVE_CONVERT ?? "").trim().toLowerCase());

/** A converted call, marked by the guard for its call id (isConvertedCall). */
type Call = { name: string; arguments: string };

/** What to do with an answer's native calls: append `converted`, or send `nudge`. */
export type NativeVerdict = { converted: Call[]; nudge?: undefined } | { converted?: undefined; nudge: string };

type HitAction = "converted" | "nudged" | "failed";

/**
 * Checks one worker's answers for native calls. `check` returns the calls to append
 * to the answer, or the corrective message to send, or undefined when there is
 * nothing to do; it throws when the model keeps calling natively, so the turn ends
 * with a visible error. The caps live in `state`, which a failover to another
 * account keeps.
 *
 * An answer's native calls convert only all together, and only as one parallel batch
 * the model meant to run: the answer's own tool_calls are empty; every native call of
 * the run maps to a tool in this request's list; all came in one assistant message
 * before any tool_result (a later one is a retry or a fallback after the refusal); no
 * two are the same call; and each is the tool's own spelling, was refused inside the
 * query (so it never ran), and has input that fits the tool's contract. Otherwise the
 * answer gets a correction. An answer with tool_calls never converts: a
 * native call beside them may be a draft of one of them under another tool (a
 * placeholder machine_write_file before the real apply_patch), and running it after
 * the real call would undo it.
 */
export class NativeToolGuard {
  private readonly allowed: ReadonlySet<string>;
  private readonly convert = nativeConvertEnabled();

  constructor(
    private readonly tools: ReadonlyMap<string, ToolDescriptor>,
    private readonly sessionId: string,
    private readonly state: NudgeState,
    private readonly threadId?: string,
  ) {
    this.allowed = new Set(tools.keys());
  }

  /** `text` is the answer's final text as Codex would get it: any non-blank text nudges. */
  check(
    uses: readonly NativeToolUse[],
    toolCalls: readonly { name: string }[],
    text: string,
    viaFallback: boolean,
  ): NativeVerdict | undefined {
    // Every answer counts, even one with no native call (corrected for another reason).
    if (viaFallback || text.trim() !== "") this.state.text.sawText = true;
    // A name the answer already calls properly needs no correction.
    const called = new Set(toolCalls.map((call) => call.name));
    const hits = uses
      .map((use) => ({ use, match: codexToolMatch(use.name, this.allowed) }))
      .filter((hit): hit is { use: NativeToolUse; match: { name: string; exact: boolean } } =>
        hit.match !== undefined && !called.has(hit.match.name));
    if (hits.length === 0) return undefined;
    const answer = this.answerReason(uses, toolCalls, text, viaFallback);
    let verdicts = hits.map((hit) => ({
      ...hit,
      ...(answer ? { args: undefined, reason: answer } : this.convertible(hit.use, hit.match)),
    }));
    // Two natives that become the same Codex call (12 and "12", input and patch) are
    // one call made twice: the whole answer nudges.
    if (verdicts.every((verdict) => verdict.args !== undefined)) {
      const calls = verdicts.map((verdict) => `${verdict.match.name}\u0000${this.callKey(verdict.match.name, verdict.args!)}`);
      if (new Set(calls).size < calls.length)
        verdicts = verdicts.map((verdict) => ({ ...verdict, args: undefined, reason: "duplicate" }));
    }
    if (verdicts.every((verdict) => verdict.args !== undefined)) {
      for (const verdict of verdicts) this.log(verdict.match.name, "converted", "refused-in-query");
      return {
        converted: verdicts.map((verdict) => markConverted({ name: verdict.match.name, arguments: verdict.args! })),
      };
    }
    const pending = [...new Set(hits.map((hit) => hit.match.name))];
    const reasons = () => verdicts.map((verdict) => [verdict.match.name, verdict.reason ?? "mixed"] as const);
    const repeat = pending.find((name) => this.state.nudged.has(name));
    if (repeat) {
      for (const [name, reason] of reasons()) this.log(name, "failed", `repeat:${reason}`);
      throw new Error(
        `Claude called Codex tool ${repeat} as a native tool again after a correction (session ${this.sessionId}); no tool ran`,
      );
    }
    if (this.state.count >= MAX_NUDGES) {
      for (const [name, reason] of reasons()) this.log(name, "failed", `cap:${reason}`);
      throw new Error(
        `Claude kept calling Codex tools as native tools after ${MAX_NUDGES} corrections: ${pending[0]} (session ${this.sessionId}); no tool ran`,
      );
    }
    this.state.count++;
    for (const [name, reason] of reasons()) this.log(name, "nudged", reason);
    for (const name of pending) {
      this.state.nudged.add(name);
      console.log(JSON.stringify({ nativeToolNudge: { sessionId: this.sessionId, name } }));
    }
    return { nudge: nudgeMessage(pending, refusedInputs(hits, this.tools)) };
  }

  /** Why the answer as a whole keeps the nudge, or undefined when its natives may convert. */
  private answerReason(
    uses: readonly NativeToolUse[],
    toolCalls: readonly { name: string }[],
    text: string,
    viaFallback: boolean,
  ): string | undefined {
    if (!this.convert) return "disabled";
    if (toolCalls.length > 0) return "answer-has-calls";
    // A plain-text JSON answer's own text says nothing of the prose around it, so
    // the proxy cannot tell that it was silent (review r1 F1).
    if (viaFallback) return "fallback";
    // Bubble, 03:22 PCT Dec 9: with any text the proxy cannot tell "I couldn't run it"
    // from "I've decided not to", so only a silent answer converts.
    if (text.trim() !== "") return "has-text";
    if (this.state.text.sawText) return "text-earlier";
    const matches = uses.map((use) => codexToolMatch(use.name, this.allowed));
    if (matches.some((match) => match === undefined)) return "other-native";
    if (uses.some((use) => use.afterResult) || new Set(uses.map((use) => use.messageId)).size > 1)
      return "not-one-batch";
    return undefined;
  }

  /** A converted call's arguments in a form two equal calls share: key-sorted JSON, or a custom tool's raw string. */
  private callKey(name: string, args: string): string {
    return this.tools.get(name)!.type === "custom" ? args : canonical(JSON.parse(args));
  }

  /** The Codex arguments for one native call, or why it keeps the nudge. */
  private convertible(
    use: NativeToolUse,
    match: { name: string; exact: boolean },
  ): { args: string; reason?: undefined } | { args?: undefined; reason: string } {
    if (!match.exact) return { reason: "inexact-name" };
    if (!use.refused) return { reason: "not-refused" };
    const tool = this.tools.get(match.name)!;
    if (tool.type !== "function" && tool.type !== "custom" && tool.type !== "tool_search")
      return { reason: "unsupported-type" };
    if (hasUnsafeInteger(use.input)) return { reason: "invalid-args" };
    const args = nativeArguments(tool, use.input);
    return args === undefined ? { reason: "invalid-args" } : { args };
  }

  /** One line per native call: the tool, the thread and what happened, never arguments. */
  private log(tool: string, action: HitAction, reason: string): void {
    console.log(JSON.stringify({ nativeToolHit: { tool, threadId: this.threadId, action, reason } }));
  }
}

// Past-tense narration of the user in the reply he reads ("Told Alex ..."), which
// belongs in a log, not in the answer. Case-sensitive and anchored, so a first-person
// "I told Hinson ..." is not counted.
const THIRD_PERSON = /^(Told|Giving|Gave|Pointed|Offered|Asked) (Alex|him|the user)\b/;
let thirdPersonCount = 0;

export function thirdPersonVerb(text: string): string | undefined {
  return THIRD_PERSON.exec(text.trimStart())?.[1];
}

/** Logs a third-person reply opening (session id, verb, running count); text is unchanged. */
export function noteThirdPerson(text: string, sessionId: string): string | undefined {
  const verb = thirdPersonVerb(text);
  if (!verb) return undefined;
  thirdPersonCount++;
  console.log(JSON.stringify({ thirdPersonText: { sessionId, verb, count: thirdPersonCount } }));
  return verb;
}
