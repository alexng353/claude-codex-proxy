/**
 * Repairs tool-call arguments Claude wrote as almost-JSON (proxy-args-json-repair).
 *
 * Codex rejects a call whose arguments do not parse ("failed to parse function
 * arguments") and the model pays a whole request to retry: 3,257 such calls Nov 1-11,
 * nearly all one of two shapes:
 *
 * 1. A backslash inside a string before a character JSON cannot escape (shell or grep
 *    text: `\$`, `\|`, `\(`). The model meant a literal backslash, so it is doubled.
 * 2. A raw U+0000-U+001F inside a string (a heredoc's newline). It becomes `\n`,
 *    `\t` or `\u00XX`, which decodes back to the same character.
 *
 * Either one shows the model typed the call as raw text, not as JSON, and that holds
 * for every string in it. So a call is refused when its argument text holds, in any
 * string, an escape that reads two ways: `\\` `\/` `\n` `\r` `\t`, or `\u` plus four
 * hex digits. In raw text those were meant raw, and decoding them would run a
 * different command: `reports\note` would split at a newline, in the string that
 * needs a repair (PAJR-H1) or in a sibling such as cmd beside a justification
 * holding `\$` (PAJR-H2). Such a call passes through byte-identical for Codex to
 * reject, as before.
 *
 * Two escapes read only one way and no longer refuse a call (pjzn: 478 of the 604
 * failures recorded Dec 18-25 were refused for them alone):
 *
 * - `\"` is a quote. Text that holds a raw quote in a string cannot be a string at
 *   all, so the model escaped it on purpose; it is kept as written.
 * - `\b` and `\f`, beside at least one lone backslash, are a regex word boundary or
 *   a printf escape typed raw (`grep 'foo\b\|bar'`), never a backspace or form
 *   feed. They are doubled like a lone backslash. Without a lone backslash nothing
 *   shows the call was typed raw, so they still refuse it.
 *
 * Then every repair has exactly one reading: a backslash is itself unless it escapes
 * a quote, and a raw control character is itself.
 *
 * Only string contents change; whitespace between tokens is valid JSON already.
 * Anything else (an unescaped quote, truncation) has no single reading and is left
 * for Codex to reject as before. Callers parse first and repair only on failure,
 * so valid JSON is never rewritten.
 *
 * Known gap (PAJR-L1, contrived): an unescaped quote ends the string early. If the
 * pieces it splits into happen to form a valid object once repaired, that object is
 * sent instead of being rejected.
 */
export type ArgsRepairKind = "escape" | "control" | "escape+control";

const BACKSLASH = 0x5c;
const QUOTE = 0x22;
/** Valid JSON escapes whose raw reading differs from their decoded one. */
const TWO_READINGS = new Set(["\\", "/", "n", "r", "t"]);
/** Valid JSON escapes that, beside a lone backslash, were typed raw (regex, printf). */
const RAW_BESIDE_LONE = new Set(["b", "f"]);
const HEX4 = /^[0-9a-fA-F]{4}$/;

type Piece = "lone" | "rawLetter";

/**
 * The repaired text and what changed, or undefined when there is nothing to repair
 * or the call also holds an escape with two readings (it then stays as written).
 */
export function repairJsonStrings(text: string): { text: string; escapes: number; controls: number } | undefined {
  // First pass: classify every backslash, so the decision is call-wide.
  const pieces = new Map<number, Piece>();
  let lone = 0;
  let rawLetters = 0;
  let controls = 0;
  let ambiguous = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!inString) {
      if (code === QUOTE) inString = true;
      continue;
    }
    if (code === QUOTE) inString = false;
    else if (code === BACKSLASH) {
      const next = text[i + 1];
      if (next === '"') i++;
      else if (next !== undefined && TWO_READINGS.has(next)) {
        ambiguous++;
        i++;
      } else if (next !== undefined && RAW_BESIDE_LONE.has(next)) {
        pieces.set(i, "rawLetter");
        rawLetters++;
        i++;
      } else if (next === "u" && HEX4.test(text.slice(i + 2, i + 6))) {
        ambiguous++;
        i += 5;
      } else {
        // A literal backslash; what follows is read on its own next iteration.
        pieces.set(i, "lone");
        lone++;
      }
    } else if (code < 0x20) controls++;
  }
  if (lone + controls === 0 || ambiguous > 0) return undefined;
  // backslash-b/f read raw only where a lone backslash shows the call was typed raw.
  if (rawLetters > 0 && lone === 0) return undefined;

  // Second pass: double each lone backslash and raw backslash-b/f, escape controls.
  let out = "";
  inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code = ch.charCodeAt(0);
    if (!inString) {
      if (code === QUOTE) inString = true;
      out += ch;
    } else if (code === QUOTE) {
      inString = false;
      out += ch;
    } else if (code === BACKSLASH) {
      const piece = pieces.get(i);
      if (piece === "lone") out += "\\\\";
      else if (piece === "rawLetter") {
        out += "\\\\" + text[i + 1];
        i++;
      } else {
        // A kept escape: an escaped quote (the only kind left once ambiguous is 0).
        out += ch + text[i + 1];
        i++;
      }
    } else if (code < 0x20) {
      out += code === 0x0a ? "\\n" : code === 0x09 ? "\\t" : `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return { text: out, escapes: lone + rawLetters, controls };
}

/**
 * The arguments to send Codex: unchanged when they parse or when no repair yields a
 * JSON object; otherwise the repaired text, logged as one line with no argument text.
 */
export function repairToolArguments(args: string, context: { tool: string; threadId?: string; silent?: boolean }): string {
  try {
    JSON.parse(args);
    return args;
  } catch {}
  const repair = repairJsonStrings(args);
  if (!repair) return args;
  let value: unknown;
  try {
    value = JSON.parse(repair.text);
  } catch {
    return args;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return args;
  const kind: ArgsRepairKind = repair.escapes && repair.controls ? "escape+control" : repair.escapes ? "escape" : "control";
  // silent: a second reader of the same arguments (the scratch wall) logs nothing.
  if (!context.silent)
    console.log(JSON.stringify({ argsRepaired: repair.escapes + repair.controls, kind, tool: context.tool, threadId: context.threadId }));
  return repair.text;
}
