// proxy-args-structured-cmd (c1): tool-call arguments as a JSON object.
//
// Claude returns tool calls inside StructuredOutput. With `arguments` a string, the
// arguments JSON is escaped twice: once by hand inside the string, once by the outer
// layer. Every recorded bad-JSON failure (2,974 on Forge in December, all
// claude-opus-5-5) sat in the hand-escaped layer; the outer layer parsed every time.
// The schema also accepts an object, which the proxy turns into the string Codex
// expects, so the model escapes once. A string still takes today's path, repair
// included. On by default since Forge canary run 5 (Dec 31 2026: F1 5.92/1k against a
// 20.9/1k baseline median); PROXY_ARGS_OBJECT=0 is the kill switch and restores HEAD
// 5281e07's schema, prompt and runtime path.

/** The kill switch for object arguments: exactly "0" turns them off. */
export const ARGS_OBJECT_FLAG = "PROXY_ARGS_OBJECT";

export function argsObjectEnabled(): boolean {
  return process.env[ARGS_OBJECT_FLAG] !== "0";
}

/** The `arguments` schema for one tool call. */
export function argumentsSchema(objects = argsObjectEnabled()): Record<string, unknown> {
  if (!objects) return { type: "string" };
  return {
    anyOf: [
      { type: "object", description: "A function tool's parameters, as a JSON object." },
      { type: "string", description: "A custom tool's exact raw input." },
    ],
  };
}

/** The prompt sentence on how to write a function tool's arguments. */
export function functionArgumentsRule(objects = argsObjectEnabled()): string {
  return objects
    ? "For a function tool, arguments must be the JSON object of its parameters, not a string."
    : "For a function tool, arguments must be a JSON object encoded as a string.";
}

// Calls whose arguments the model sent as something other than a string. Custom tools
// take raw text, so such a call to one is corrected, never stringified into its input.
const notString = new WeakSet<object>();
// Of those, calls holding a number JSON text cannot round-trip: Claude Code has already
// parsed the object, so an integer past 2^53 is rounded (review r1). The digits only
// survive in the string form, so these calls get a correction asking for it.
const inexact = new WeakSet<object>();

/** True when a number in the value cannot be written back exactly as it was sent. */
export function hasInexactNumber(value: unknown): boolean {
  if (typeof value === "number")
    return !Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  if (Array.isArray(value)) return value.some(hasInexactNumber);
  return !!value && typeof value === "object" && Object.values(value).some(hasInexactNumber);
}

/** True when the model's object arguments held a number that may have been rounded. */
export function sentInexactNumber(call: object): boolean {
  return inexact.has(call);
}

/** True when the model sent this call's arguments as a non-string (now stringified). */
export function sentAsObject(call: object): boolean {
  return notString.has(call);
}

/**
 * Turns non-string arguments into JSON text in place, when the flag is on. The call
 * objects stay the same, so markers set on them elsewhere hold. Flag off, nothing is
 * touched: the schema allows only strings then, as before.
 */
export function stringifyObjectArguments(calls: unknown[]): void {
  if (!argsObjectEnabled()) return;
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    const record = call as { arguments?: unknown };
    if (typeof record.arguments === "string" || record.arguments === undefined) continue;
    notString.add(call);
    if (hasInexactNumber(record.arguments)) inexact.add(call);
    record.arguments = JSON.stringify(record.arguments);
  }
}

/**
 * Option 3, behind PROXY_ARGS_OBJECT_NOTE ("1" or "ab", see noteArm): one line for each turn on a
 * worker resumed from a stored session. Such chats copy the string arguments in their
 * history (canary run 5: 68 of 480 calls as strings, against 8 of 822 in new chats).
 * Only with object arguments on and a function tool in the request.
 */
export const ARGS_NOTE_FLAG = "PROXY_ARGS_OBJECT_NOTE";
export const RESUMED_ARGUMENTS_NOTE =
  "From now on, send each function tool's arguments as a JSON object of its parameters, even where earlier calls in this conversation used a JSON string.";

/**
 * "1": every resumed worker gets the line. "ab": only chats in the note arm, the rest being
 * a same-time control; the string share falls by itself as pre-object histories age out,
 * so only arms compared at once show the effect. The arm is per chat, from a hash of the
 * Codex thread id, so every worker of a chat (resumes, failovers, replays) stays in one arm.
 * A Codex fork of a note-arm chat into a control-arm thread can still resume a transcript
 * that holds the line (continuations match on history, not thread; review r3), so the
 * canary drops such control chats from its count. No thread: no arm, no line.
 */
export function noteArm(threadId: string | undefined): "note" | "control" | "off" {
  const flag = process.env[ARGS_NOTE_FLAG];
  if (flag === "1") return "note";
  if (flag !== "ab" || !threadId) return "off";
  const digit = parseInt(new Bun.CryptoHasher("sha256").update(threadId).digest("hex").charAt(0), 16);
  return digit % 2 === 0 ? "note" : "control";
}

export function resumedArgumentsNote(tools: ReadonlyArray<{ type?: string }>, threadId: string | undefined): string | undefined {
  if (noteArm(threadId) !== "note" || !argsObjectEnabled()) return undefined;
  return tools.some((tool) => tool.type === "function") ? RESUMED_ARGUMENTS_NOTE : undefined;
}

/** The JSON-object shape the native-call nudge shows, per the flag. */
export function nudgeArgumentsExample(objects = argsObjectEnabled()): string {
  return objects ? "{...parameters}" : '"<json string>"';
}
