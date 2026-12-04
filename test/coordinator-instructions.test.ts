import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAgentIdentity, withAgentInstructions } from "../src/agent-identity";
import { setThreadAgentName } from "../src/sessions";

// Private database; no proxy process, model call, or production state.
const priorStateDir = process.env.PROXY_STATE_DIR;
process.env.PROXY_STATE_DIR = mkdtempSync(join(process.env.POTETO_SCRATCH ?? tmpdir(), "identity-test-"));
afterAll(() => {
  if (priorStateDir === undefined) delete process.env.PROXY_STATE_DIR;
  else process.env.PROXY_STATE_DIR = priorStateDir;
});
setThreadAgentName("coordinator", "Bubble, Alex's coordinator");
setThreadAgentName("worker", "Builder");
const blocks = "before\n<apps_instructions>\napp help\n</apps_instructions>\nbetween\n<plugins_instructions>\nplugin help\n</plugins_instructions>\nafter";
for (const transform of [withAgentIdentity, withAgentInstructions]) {
  test(`${transform.name} trims only coordinator developer instruction blocks`, () => {
    const request = { model: "claude-opus-5-5", prompt_cache_key: "coordinator", input: [
      { role: "developer", content: blocks },
      { role: "user", content: blocks },
      { role: "assistant", content: blocks },
      { role: "developer", content: [{ type: "input_text", text: blocks }] },
    ] };
    const result = transform(request);
    expect((result.input as any[])[0].content).toBe("before\n\nbetween\n\nafter");
    expect((result.input as any[])[3].content[0].text).toBe("before\n\nbetween\n\nafter");
    expect((result.input as any[])[1]).toEqual(request.input[1]);
    expect((result.input as any[])[2]).toEqual(request.input[2]);
    expect(request.input[0].content).toBe(blocks);
    expect(transform(result)).toEqual(result);
  });
  test(`${transform.name} keeps workers, unknown identities and malformed tags unchanged`, () => {
    for (const key of ["worker", "unknown"]) {
      const request = { model: "claude-opus-5-5", prompt_cache_key: key, input: [{ role: "developer", content: blocks }] };
      expect(transform(request).input).toEqual(request.input);
    }
    const request = { model: "claude-opus-5-5", prompt_cache_key: "coordinator", input: [{role: "developer", content: "<apps_instructions>unclosed"}] };
    expect(transform(request).input).toEqual(request.input);
  });
}

test("stray inline unclosed mentions do not consume intervening developer instructions", () => {
  const text = "Mention <apps_instructions> here without a closing tag.\nKeep this instruction.\n<apps_instructions>\noptional help\n</apps_instructions>\nKeep this too.";
  const request = {model: "claude-opus-5-5", prompt_cache_key: "coordinator", input: [{role:"developer",content:text}]};
  expect((withAgentIdentity(request).input as any[])[0].content).toBe("Mention <apps_instructions> here without a closing tag.\nKeep this instruction.\n\nKeep this too.");
});
