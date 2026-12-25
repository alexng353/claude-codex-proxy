import { describe, expect, test } from "bun:test";
import { repairToolArguments } from "../src/args-json";
import { literalRead } from "./literal-read";

// pjzn replay fixtures: synthetic tool-call arguments shaped like the 604 failures
// recorded Dec 18-25 (Forge and Arch rollouts). No recorded text is copied; each row
// copies the escape mix of a real shape. Same notation as args-json-repair.test.ts:
// ⧵ is one backslash, ⏎ a raw LF, ⇥ a raw tab.
const j = (strings: TemplateStringsArray, ...values: unknown[]) =>
  strings.reduce((text, part, i) => text + part + (i < values.length ? String(values[i]) : ""), "")
    .replaceAll("⧵", String.fromCharCode(92))
    .replaceAll("⏎", String.fromCharCode(10))
    .replaceAll("⇥", String.fromCharCode(9));

const BS = String.fromCharCode(92);

const repair = (args: string) => repairToolArguments(args, { tool: "exec_command", silent: true });

// [shape, arguments, expected cmd (or other field) after repair]
const REPAIRED: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
  ["word boundary + lone pipe", j`{"cmd":"rg -n 'handle_event⧵b⧵|handle_event(' -g '*.rs' crates"}`, { cmd: j`rg -n 'handle_event⧵b⧵|handle_event(' -g '*.rs' crates` }],
  ["lone dot + word boundary, workdir", j`{"cmd":"grep -nE '⧵.test⧵b' a | wc -l","workdir":"/w"}`, { cmd: j`grep -nE '⧵.test⧵b' a | wc -l`, workdir: "/w" }],
  ["printf form feed + lone pipe", j`{"cmd":"printf '%s⧵f' x ⧵| od -c"}`, { cmd: j`printf '%s⧵f' x ⧵| od -c` }],
  ["lone w + word boundary, number field", j`{"cmd":"rg 'fn ⧵w+⧵b' src","yield_time_ms":10000}`, { cmd: j`rg 'fn ⧵w+⧵b' src`, yield_time_ms: 10000 }],
  ["sibling: word boundary in cmd, lone dollar in justification", j`{"cmd":"grep -c '⧵bx' f","justification":"count ⧵$ uses"}`, { cmd: j`grep -c '⧵bx' f`, justification: j`count ⧵$ uses` }],
  ["heredoc newlines + lone dollar", j`{"cmd":"cat <<EOF⏎cost ⧵$5⏎EOF"}`, { cmd: j`cat <<EOF⏎cost ⧵$5⏎EOF` }],
  ["argv with word boundary + lone paren", j`{"cmd":["rg","-n","⧵bTODO⧵b","--","a⧵(b"]}`, { cmd: ["rg", "-n", j`⧵bTODO⧵b`, "--", j`a⧵(b`] }],
  ["lone brackets in a nested object", j`{"query":"x ⧵[y⧵]","opts":{"limit":8}}`, { query: j`x ⧵[y⧵]`, opts: { limit: 8 } }],
  ["tab + lone backslash-d", j`{"cmd":"grep -P '⧵d+'⇥f"}`, { cmd: j`grep -P '⧵d+'⇥f` }],
  ["short unicode escape is lone", j`{"cmd":"printf ⧵u12 x"}`, { cmd: j`printf ⧵u12 x` }],
];

// Two readings or no reading: these must reach Codex byte-identical, as before.
const PASSED_THROUGH: ReadonlyArray<readonly [string, string]> = [
  ["escaped quotes + lone pipe", j`{"cmd":"grep -rn ⧵"foo_bar⧵" src ⧵| head"}`],
  ["escaped quote in a bracket + lone pipe", j`{"cmd":"grep -n 'foo⧵|[⧵"]bar' x"}`],
  ["heredoc newlines + escaped quotes", j`{"cmd":"cat > /w/a.sh <<'EOF'⏎echo ⧵"hi⧵"⏎EOF"}`],
  ["escaped quotes that may be a raw shell backslash-quote (review R1)", j`{"cmd":"echo ⧵"echo ⧵"one; echo SECOND⧵"⧵" | grep ⧵;"}`],
  ["word boundary + unescaped quote", j`{"cmd":"grep '⧵bfoo' "x" f"}`],
  ["word boundary + raw newline, no lone backslash", j`{"cmd":"grep '⧵bfoo'⏎ls"}`],
  ["escaped backslash + lone dollar", j`{"cmd":"echo ⧵⧵ ⧵$x"}`],
  ["backslash-t + lone dollar", j`{"cmd":"awk -F'⧵t' '{print ⧵$1}'"}`],
  ["backslash-slash + lone dollar", j`{"cmd":"sed 's/a⧵/b/⧵$x/'"}`],
  ["four-hex unicode + lone dollar", j`{"cmd":"echo ⧵u0041 ⧵$x"}`],
  ["heredoc with raw quotes + lone dollar", j`{"cmd":"cat <<'EOF'⏎print("x")⏎EOF ⧵$y"}`],
  ["unescaped quotes only (expected , or })", j`{"cmd":"echo "hi""}`],
  ["truncated after a lone pipe", j`{"cmd":"ls ⧵|`],
  ["heredoc newlines + backslash-n in Python (PAJR-H1)", j`{"cmd":"python3 - <<'EOF'⏎print('a⧵nb')⏎EOF"}`],
];

const VALID = [
  j`{"cmd":"grep -P '⧵⧵bfoo⧵⧵b' f","n":"⧵b⧵f"}`,
  j`{"cmd":"echo ⧵"a⧵" ⧵⧵$x","m":"⧵u00e9⧵/⧵n⧵t"}`,
];

describe("pjzn replay fixtures", () => {
  test("fixture count stays within the scrubbed-fixture budget (30)", () => {
    expect(REPAIRED.length + PASSED_THROUGH.length + VALID.length).toBeLessThanOrEqual(30);
  });

  for (const [shape, args, value] of REPAIRED) {
    test(`repairs: ${shape}`, () => {
      expect(() => JSON.parse(args)).toThrow();
      const out = repair(args);
      expect(JSON.parse(out)).toEqual(value);
      // The repair agrees with the literal reading of what the model typed.
      expect(JSON.stringify(JSON.parse(out))).toBe(JSON.stringify(literalRead(args)));
    });
  }

  for (const [shape, args] of PASSED_THROUGH) {
    test(`passes through: ${shape}`, () => {
      expect(() => JSON.parse(args)).toThrow();
      expect(repair(args)).toBe(args);
    });
  }

  test("valid JSON is byte-identical", () => {
    for (const args of VALID) expect(repair(args)).toBe(args);
  });
});

describe("repair property: never a different value than the literal reading", () => {
  // Deterministic PRNG (mulberry32) so a failure reproduces.
  let seed = 0x5eed;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const ATOMS = ["a", " ", "$", "|", "(", "b", "f", "n", "t", "r", "u", "0", "4", "/", "'", "[", BS, BS, BS, '"', "\n", "\t", "\u0001"];
  const piece = () => Array.from({ length: Math.floor(rand() * 14) }, () => ATOMS[Math.floor(rand() * ATOMS.length)]).join("");

  // In a repaired call every backslash was lone or a raw backslash-b/f (a two-reading
  // escape refuses the call), so these substrings count the branches it took.
  const has = (args: string, next: string) => args.includes(BS + next);

  for (const tool of ["exec_command", "write_stdin"]) {
    test(`${tool}: 20,000 generated calls; valid ones untouched, repaired ones equal the literal reading`, () => {
      const counts = { repaired: 0, rawLetter: 0, control: 0, escapedQuote: 0 };
      for (let n = 0; n < 20_000; n++) {
        const args = rand() < 0.5 ? `{"cmd":"${piece()}"}` : `{"cmd":"${piece()}","note":"${piece()}","n":1}`;
        const out = repairToolArguments(args, { tool, silent: true });
        let valid = true;
        try { JSON.parse(args); } catch { valid = false; }
        if (valid || out === args) {
          expect(out).toBe(args);
          continue;
        }
        counts.repaired++;
        if (has(args, "b") || has(args, "f")) counts.rawLetter++;
        if (has(args, '"')) counts.escapedQuote++;
        if (/[\u0000-\u001f]/.test(args)) counts.control++;
        let literal: unknown;
        try { literal = literalRead(args); } catch (cause) { throw new Error(`repaired a call with no literal reading: ${JSON.stringify(args)} (${cause})`); }
        expect(JSON.stringify(JSON.parse(out))).toBe(JSON.stringify(literal));
      }
      // Each branch is exercised, or provably never taken (review R1, R3).
      expect(counts.repaired).toBeGreaterThan(500);
      expect(counts.control).toBeGreaterThan(100);
      expect(counts.escapedQuote).toBe(0);
      if (tool === "exec_command") expect(counts.rawLetter).toBeGreaterThan(100);
      else expect(counts.rawLetter).toBe(0);
    });
  }
});
