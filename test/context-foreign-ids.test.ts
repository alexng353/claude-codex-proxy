import { expect, test } from "bun:test";
import { normalizeContext } from "../src/context.mjs";

// Alex 10:42 PCT Dec 18: a GPT chat's history held two hygiene-gate replies the
// proxy answered on Dec 14 (ids minted by src/responses.ts, prefix + 32 hex).
// After an app-server restart Codex resent the whole history and OpenAI refused
// it: "This request does not support user-supplied input item IDs."
const gateReply = {
  type: "message",
  status: "completed",
  id: "msg_08dd9bc18d814827ab808089a8f7bbb1",
  role: "assistant",
  content: [{ type: "output_text", text: "gate armed", annotations: [] }],
};
const serverReply = {
  type: "message",
  id: "msg_0a3f5c9e2b7d41c8a6e0f9b3d2c1a7e4f8b6d0c2e4a6f8b0c2",
  role: "assistant",
  content: [{ type: "output_text", text: "from OpenAI" }],
};
const codexUser = {
  type: "message",
  id: "msg_01a28a41-1324-7bc1-b7b5-b392056cd542",
  role: "user",
  content: [{ type: "input_text", text: "redo the math" }],
};
const serverReasoning = {
  type: "reasoning",
  id: "rs_0a3f5c9e2b7d41c8a6e0f9b3d2c1a7e4",
  encrypted_content: "x",
  summary: [],
};

test("proxy-minted item ids are dropped before a full history goes to OpenAI", () => {
  const out: any = normalizeContext({ model: "gpt-6.2-astra", input: [codexUser, gateReply, serverReply] });
  expect(out.input[1].id).toBeUndefined();
  expect(out.input[1].content).toEqual(gateReply.content);
  expect(out.input[1].role).toBe("assistant");
  expect(out.input[0]).toBe(codexUser);
  expect(out.input[2]).toBe(serverReply);
});

test("proxy-minted tool call ids are dropped but call_id stays", () => {
  const call = { type: "function_call", id: "fc_" + "a".repeat(32), call_id: "call_" + "b".repeat(32), name: "f", arguments: "{}" };
  const custom = { type: "custom_tool_call", id: "ctc_" + "c".repeat(32), call_id: "call_x", name: "exec", input: "" };
  const out: any = normalizeContext({ input: [call, custom] });
  expect(out.input[0].id).toBeUndefined();
  expect(out.input[0].call_id).toBe(call.call_id);
  expect(out.input[1].id).toBeUndefined();
});

test("an incremental request is scrubbed too", () => {
  const out: any = normalizeContext({ previous_response_id: "resp_1", input: [gateReply] });
  expect(out.input[0].id).toBeUndefined();
});

test("server and Codex ids, and reasoning items, are left alone", () => {
  const original = { input: [codexUser, serverReply, serverReasoning] };
  expect(normalizeContext(original)).toBe(original);
});
