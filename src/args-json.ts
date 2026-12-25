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
 * string, an escape that reads two ways: `\"` `\\` `\/` `\n` `\r` `\t`, or `\u` plus
 * four hex digits. In raw text those were meant raw, and decoding them would run a
 * different command: `reports\note` would split at a newline, in the string that
 * needs a repair (PAJR-H1) or in a sibling such as cmd beside a justification
 * holding `\$` (PAJR-H2). Such a call passes through byte-identical for Codex to
 * reject, as before.
 *
 * The escaped quote counts (pjzn review R1): beside a lone backslash it may be a
 * shell `\"` typed raw, and reading it as a plain quote can end a shell string early,
 * so `echo "echo \"a; rm x\""` would run `rm x`.
 *
 * One exception, for exec_command only (pjzn: 133 of the 604 failures recorded
 * Dec 18-25): beside at least one lone backslash, `\b` and `\f` are a regex word
 * boundary or printf escape typed raw (`grep 'foo\b\|bar'`), since a shell command
 * never means a raw backspace or form feed. They are doubled like a lone backslash.
 * Other tools (write_stdin keystrokes, file content, messages) can mean the control
 * character, so there they still refuse the call (review R3), as does a call with
 * no lone backslash, where nothing shows it was typed raw.
 *
 * Then every repair has exactly one reading: a backslash is itself, and a raw control
 * character is itself.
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
const TWO_READINGS = new Set(['"', "\\", "/", "n", "r", "t"]);
/** Valid JSON escapes that, in a shell command beside a lone backslash, were typed raw. */
const RAW_BESIDE_LONE = new Set(["b", "f"]);
const HEX4 = /^[0-9a-fA-F]{4}$/;
/** Tools whose arguments are shell commands, where a backspace or form feed is never meant. */
const SHELL_TOOLS = new Set(["exec_command"]);

type Piece = "lone" | "rawLetter";

/**
 * The repaired text and what changed, or undefined when there is nothing to repair
 * or the call also holds an escape with two readings (it then stays as written).
 * rawLetters: read `\b` and `\f` beside a lone backslash as typed raw (shell tools).
 */
export function repairJsonStrings(
  text: string,
  options: { rawLetters?: boolean } = {},
): { text: string; escapes: number; controls: number } | undefined {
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
      if (next !== undefined && (TWO_READINGS.has(next) || (!options.rawLetters && RAW_BESIDE_LONE.has(next)))) {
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
      else {
        // A raw backslash-b/f: ambiguous is 0 here, so no other escape is left.
        out += "\\\\" + text[i + 1];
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
  const repair = repairJsonStrings(args, { rawLetters: SHELL_TOOLS.has(context.tool) });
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
