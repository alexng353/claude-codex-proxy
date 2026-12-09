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

import type { ToolDescriptor } from "./request";

/** Corrective messages one Codex turn may send before native calls fail the turn. */
export const MAX_NUDGES = 2;

const MCP_PREFIX = "mcp__";

/** One native tool_use of a run, and whether Claude Code refused it inside the query. */
export type NativeToolUse = { id: string; name: string; input: unknown; refused: boolean };

/** Claude Code's in-query answer to a tool it does not have. */
export const NO_SUCH_TOOL = "No such tool available";

/**
 * The exact Codex tool name a native tool_use name means, taken from `allowed` (the
 * request's tool list), or undefined when it means none of them.
 */
export function codexToolFor(native: string, allowed: ReadonlySet<string>): string | undefined {
  return codexToolMatch(native, allowed)?.name;
}

/**
 * codexToolFor, and whether the name was a spelling of that tool (`exact`) rather
 * than a bare name matched by suffix to the one namespaced tool that ends with it.
 */
export function codexToolMatch(
  native: string,
  allowed: ReadonlySet<string>,
): { name: string; exact: boolean } | undefined {
  const bare = native.startsWith(MCP_PREFIX) ? native.slice(MCP_PREFIX.length) : native;
  const candidates = [native];
  // Claude Code spells MCP tools mcp__server__tool. Codex lists them as
  // mcp__server.tool (Today's own tools come under both mcp__today and today), so
  // that spelling is tried before server.tool.
  const split = bare.indexOf("__");
  if (bare !== native && split > 0) {
    const tool = `${bare.slice(0, split)}.${bare.slice(split + 2)}`;
    candidates.push(`${MCP_PREFIX}${tool}`, bare, tool);
  } else candidates.push(bare);
  for (const candidate of candidates) if (allowed.has(candidate)) return { name: candidate, exact: true };
  // A bare name (create_thread) means a namespaced tool only when exactly one matches.
  if (bare.includes(".") || split > 0) return undefined;
  const matches = [...allowed].filter((name) => name.endsWith(`.${bare}`));
  return matches.length === 1 ? { name: matches[0]!, exact: false } : undefined;
}

type Schema = Record<string, unknown>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
 * string is decoded when the decoded value has a declared type. Nested values are
 * left for the tool itself to check.
 */
function functionArguments(contract: unknown, input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const schema: Schema = isRecord(contract) ? contract : {};
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some((key) => typeof key === "string" && !(key in input))) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!(key in properties)) {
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
    let decoded: unknown;
    try {
      decoded = JSON.parse(value);
    } catch {
      return undefined;
    }
    if (!hasType(decoded, types)) return undefined;
    out[key] = decoded;
  }
  return JSON.stringify(out);
}

/**
 * What Codex should receive as the arguments of a native call to `tool`, or undefined
 * when the input does not fit its contract. A custom tool (apply_patch) takes a raw
 * string: the native input must hold exactly one key, a non-empty string. The
 * computer tool is never converted: a guessed click is worse than a round.
 */
export function nativeArguments(tool: ToolDescriptor, input: unknown): string | undefined {
  if (tool.type === "custom") {
    if (!isRecord(input)) return undefined;
    const values = Object.values(input);
    return values.length === 1 && typeof values[0] === "string" && values[0] !== "" ? values[0] : undefined;
  }
  if (tool.type === "function" || tool.type === "tool_search") return functionArguments(tool.contract, input);
  return undefined;
}

/** Nudges sent so far for one Codex request, shared by all its account attempts. */
export type NudgeState = { nudged: Set<string>; count: number };

export const newNudgeState = (): NudgeState => ({ nudged: new Set(), count: 0 });

export function nudgeMessage(names: readonly string[]): string {
  const lines = names.map(
    (name) =>
      `\`${name}\` is a Codex tool. Call it by returning it in StructuredOutput tool_calls: {"name":${JSON.stringify(name)},"arguments":"<json string>"}`,
  );
  return `<tool_error>\nNo tool ran: you called a Codex tool as a native Claude tool, and Claude Code has no native tools here.\n${lines.join("\n")}\nReply again with the corrected text and tool_calls.\n</tool_error>`;
}

/** The env switch: PROXY_NATIVE_CONVERT=0 keeps the nudge for every native call. */
export const nativeConvertEnabled = (): boolean => process.env.PROXY_NATIVE_CONVERT !== "0";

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
 * An answer's native calls convert only all together, only when the answer's own
 * tool_calls are empty, and only when every one is a spelling of a tool in this
 * request's list, was refused inside the query (so it never ran), and has input that
 * fits the tool's contract. Otherwise the answer gets today's nudge, unchanged. An
 * answer with tool_calls never converts: a native call beside them may be a draft of
 * one of them under another tool (a placeholder machine_write_file before the real
 * apply_patch), and running it after the real call would undo it.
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

  check(uses: readonly NativeToolUse[], toolCalls: readonly { name: string }[]): NativeVerdict | undefined {
    // A name the answer already calls properly needs no correction.
    const called = new Set(toolCalls.map((call) => call.name));
    const hits = uses
      .map((use) => ({ use, match: codexToolMatch(use.name, this.allowed) }))
      .filter((hit): hit is { use: NativeToolUse; match: { name: string; exact: boolean } } =>
        hit.match !== undefined && !called.has(hit.match.name));
    if (hits.length === 0) return undefined;
    const answered = toolCalls.length > 0;
    const verdicts = hits.map((hit) => ({ ...hit, ...this.convertible(hit.use, hit.match, answered) }));
    if (verdicts.every((verdict) => verdict.args !== undefined)) {
      for (const verdict of verdicts) this.log(verdict.match.name, "converted", "refused-in-query");
      return { converted: verdicts.map((verdict) => ({ name: verdict.match.name, arguments: verdict.args! })) };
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
    return { nudge: nudgeMessage(pending) };
  }

  /** The Codex arguments for one native call, or why it keeps the nudge. */
  private convertible(
    use: NativeToolUse,
    match: { name: string; exact: boolean },
    answered: boolean,
  ): { args: string; reason?: undefined } | { args?: undefined; reason: string } {
    if (!this.convert) return { reason: "disabled" };
    if (answered) return { reason: "answer-has-calls" };
    if (!match.exact) return { reason: "inexact-name" };
    if (!use.refused) return { reason: "not-refused" };
    const tool = this.tools.get(match.name)!;
    if (tool.type !== "function" && tool.type !== "custom" && tool.type !== "tool_search")
      return { reason: "unsupported-type" };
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
