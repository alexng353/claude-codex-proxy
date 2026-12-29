// A request with one tool of every kind the schema and prompt describe: a function,
// a custom (freeform) tool, namespaced functions and tool_search. The functions are the
// five tools with recorded failures (exec_command, write_stdin, machine_exec,
// machine_write_file, send_message_to_thread).
import type { ResponsesRequest } from "../../src/types";

export const argsObjectRequest = (): ResponsesRequest => ({
  model: "claude-opus-5-5",
  instructions: "You are Codex.",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "List the files." }] }],
  tools: [
    {
      type: "function",
      name: "exec_command",
      description: "Runs a command in a PTY.",
      parameters: {
        type: "object",
        properties: { cmd: { type: "string" }, workdir: { type: "string" }, yield_time_ms: { type: "number" } },
        required: ["cmd"],
      },
    },
    {
      type: "function",
      name: "write_stdin",
      description: "Writes characters to an exec session.",
      parameters: { type: "object", properties: { session_id: { type: "number" }, chars: { type: "string" } }, required: ["session_id"] },
    },
    { type: "custom", name: "apply_patch", description: "Apply a patch.", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } },
    {
      type: "namespace",
      name: "today",
      tools: [{
        type: "function",
        name: "machine_exec",
        description: "Run argv on a machine.",
        parameters: { type: "object", properties: { machine: { type: "string" }, argv: { type: "array", items: { type: "string" } } }, required: ["machine", "argv"] },
      }, {
        type: "function",
        name: "machine_write_file",
        description: "Write a file on a machine.",
        parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      }, {
        type: "function",
        name: "send_message_to_thread",
        description: "Send a message.",
        parameters: { type: "object", properties: { threadId: { type: "string" }, prompt: { type: "string" } }, required: ["threadId", "prompt"] },
      }],
    },
    { type: "tool_search", description: "Search deferred tools." },
  ],
} as unknown as ResponsesRequest);
