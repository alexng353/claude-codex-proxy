import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleRequest } from "../src/app";
import { closeIdleWorkers } from "../src/claude";

// Lead ruling 23:51 PCT Dec 31: with PROXY_ARGS_OBJECT_NOTE unset, what the proxy sends
// Claude (argv, system prompt file and every stdin line) on a fresh, a live, a resumed and a live-resumed turn
// is byte-identical to 2c11070, the commit before the resumed-chat line. The fixture was
// recorded by running this file in a 2c11070 tree with PIN_RECORD=1. Only run-specific
// values (temp paths, UUIDs, call ids) are normalized.

const FIXTURE = join(import.meta.dir, "fixtures/args-note-pin-2c11070.json");
let directory = "";
const saved: Record<string, string | undefined> = {};
const KEYS = ["CLAUDE_BIN", "PROXY_STATE_DIR", "CLAUDE_CONFIG_DIR", "PROXY_ARGS_OBJECT", "PROXY_ARGS_OBJECT_NOTE"];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "args-note-pin-"));
  for (const k of KEYS) saved[k] = process.env[k];
  const mock = join(directory, "claude");
  await writeFile(mock, `#!/bin/sh
printf '%s\\n' "$*" >> '${directory}/argv'
prev=""; for a in "$@"; do [ "$prev" = --system-prompt-file ] && sha256sum "$a" | cut -c1-64 >> '${directory}/sysprompts'; prev=$a; done
while IFS= read -r input; do
  printf '%s\\n' "$input" >> '${directory}/inputs'
  if printf '%s' "$input" | grep -q 'pin-first' && ! printf '%s' "$input" | grep -q 'tool_result'; then
    printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"structured_output":{"text":"","tool_calls":[{"name":"lookup","arguments":{"query":"value"}},{"name":"lookup","arguments":"{\\"query\\":\\"str\\"}"}]}}'
  else
    printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"structured_output":{"text":"mock-ok","tool_calls":[]}}'
  fi
done
`);
  await chmod(mock, 0o755);
  process.env.CLAUDE_BIN = mock;
  process.env.PROXY_STATE_DIR = join(directory, "state");
  process.env.CLAUDE_CONFIG_DIR = join(directory, "claude-config");
  delete process.env.PROXY_ARGS_OBJECT;
  delete process.env.PROXY_ARGS_OBJECT_NOTE;
});

afterAll(async () => {
  closeIdleWorkers();
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  await rm(directory, { recursive: true, force: true });
});

const normalize = (text: string) => text
  .replaceAll(directory, "<DIR>")
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<UUID>")
  .replace(/call_[A-Za-z0-9_-]+/g, "<CALL>")
  .replace(/--system-prompt-file \S+/g, "--system-prompt-file <FILE>");

test("PROXY_ARGS_OBJECT_NOTE unset: argv and stdin match 2c11070 byte for byte", async () => {
  const tools = [{ type: "function", name: "lookup", parameters: { type: "object" } }];
  const base = { model: "claude-opus-5-5", instructions: "note-pin", tools };
  const send = async (input: unknown) => (await (await handleRequest(new Request("http://local/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...base, input }),
  }))).json()) as any;
  const first = await send("pin-first");
  const calls = first.output.filter((item: any) => item.type === "function_call");
  const history: unknown[] = [{ role: "user", content: "pin-first" },
    ...calls.map((c: any) => ({ type: "function_call", name: c.name, call_id: c.call_id, arguments: c.arguments })),
    ...calls.map((c: any) => ({ type: "function_call_output", call_id: c.call_id, output: "result" }))];
  const live = await send(history);
  const h2 = [...history, { role: "assistant", content: live.output[0].content[0].text }, { role: "user", content: "pin-third" }];
  closeIdleWorkers();
  const resumed = await send(h2);
  await send([...h2, { role: "assistant", content: resumed.output[0].content[0].text }, { role: "user", content: "pin-fourth" }]);
  closeIdleWorkers();
  const got = {
    argv: normalize(await readFile(join(directory, "argv"), "utf8")).split("\n").filter(Boolean),
    inputs: normalize(await readFile(join(directory, "inputs"), "utf8")).split("\n").filter(Boolean),
    systemPromptSha256: (await readFile(join(directory, "sysprompts"), "utf8")).split("\n").filter(Boolean),
  };
  expect(got.argv.filter((a) => a.includes("--resume"))).toHaveLength(1);
  expect(got.inputs).toHaveLength(4);
  if (process.env.PIN_RECORD === "1") await writeFile(FIXTURE, JSON.stringify(got, null, 1) + "\n");
  expect(got).toEqual(JSON.parse(await readFile(FIXTURE, "utf8")));
});
