import { argumentsSchema, functionArgumentsRule } from "./args-object";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ResponseContentPart,
  ResponseInputItem,
  ResponsesRequest,
  ResponseTool,
} from "./types";
import { CONVERTED_CALL_PREFIX } from "./native-tools";

export const COMPUTER_TOOL_NAME = "__codex_computer_use";
export const TOOL_SEARCH_NAME = "__codex_tool_search";

/**
 * Codex's own compaction prompt and summary prefix (codex-rs
 * prompts/templates/compact, 0.155), so a Claude conversation compacted here
 * reads like one Codex compacted locally.
 */
export const SUMMARIZATION_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.`;
export const SUMMARY_PREFIX = `Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:`;

/**
 * Marks compaction items this proxy wrote. Codex stores `encrypted_content`
 * opaquely and returns it unchanged in later requests; an item OpenAI wrote is
 * encrypted for OpenAI and cannot be read here.
 */
const COMPACTION_PREFIX = "claude-codex-proxy.compaction.v1:";
const COMPACTION_ITEM_TYPES = new Set([
  "compaction",
  "compaction_summary",
  "context_compaction",
]);

/** Codex remote compaction (v2) appends this item to the history it wants summarized. */
export const isCompactionRequest = (request: ResponsesRequest): boolean =>
  Array.isArray(request.input) &&
  request.input.at(-1)?.type === "compaction_trigger";

export const encodeCompaction = (summary: string): string =>
  COMPACTION_PREFIX + Buffer.from(summary, "utf8").toString("base64");

function compactionSummary(item: ResponseInputItem): string {
  const content = item.encrypted_content;
  if (typeof content !== "string" || !content.startsWith(COMPACTION_PREFIX))
    throw new Error(
      "Unsupported Claude input: this history contains a compaction item another provider wrote, which Claude cannot read. Start a new task.",
    );
  return Buffer.from(
    content.slice(COMPACTION_PREFIX.length),
    "base64",
  ).toString("utf8");
}

/** Rejects unreadable compaction items before any Claude process starts. */
export function validateCompactionItems(request: ResponsesRequest): void {
  if (typeof request.input === "string") return;
  for (const item of request.input)
    if (item.type && COMPACTION_ITEM_TYPES.has(item.type))
      compactionSummary(item);
}

export type ToolDescriptor = {
  proxyName: string;
  name: string;
  namespace?: string;
  type: "function" | "custom" | "computer" | "tool_search";
  description?: string;
  contract?: unknown;
};

/**
 * Tools callable on this turn: the request's registry plus deferred tools that
 * Codex loaded through earlier tool_search results. Codex does not repeat
 * loaded tools in `request.tools`, so omitting them makes a found tool uncallable.
 */
export function requestTools(request: ResponsesRequest): ResponseTool[] {
  const loaded =
    typeof request.input === "string"
      ? []
      : request.input.flatMap((item) =>
          item.type === "tool_search_output" && Array.isArray(item.tools)
            ? (item.tools as ResponseTool[])
            : [],
        );
  return [...(request.tools ?? []), ...loaded];
}

export function toolDescriptors(tools: ResponseTool[]): ToolDescriptor[] {
  const descriptors: ToolDescriptor[] = [];
  for (const tool of tools) {
    if (tool.type === "tool_search") {
      descriptors.push({
        proxyName: TOOL_SEARCH_NAME,
        name: "tool_search",
        type: "tool_search",
        description:
          tool.description ??
          "Search deferred Codex tools and load matching tools for the next model call.",
        contract: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description:
                "Specific names and capabilities of the deferred tools to load.",
            },
            limit: {
              type: "number",
              description: "Maximum tools to load. Defaults to 8.",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
      });
      continue;
    }
    if (tool.type === "namespace") {
      descriptors.push(
        ...toolDescriptors(tool.tools ?? []).map((nested) => ({
          ...nested,
          namespace: tool.name,
          proxyName: `${tool.name}.${nested.proxyName}`,
        })),
      );
      continue;
    }
    if (tool.type === "computer" || tool.type === "computer_use_preview") {
      descriptors.push({
        proxyName: COMPUTER_TOOL_NAME,
        name: "computer",
        type: "computer",
        description:
          "Control the Codex Desktop browser using visual computer actions.",
      });
      continue;
    }
    if (!tool.name) continue;
    descriptors.push({
      proxyName: tool.namespace ? `${tool.namespace}.${tool.name}` : tool.name,
      name: tool.name,
      namespace: tool.namespace,
      type: tool.type === "custom" ? "custom" : "function",
      description: tool.description,
      contract: tool.type === "custom" ? tool.format : tool.parameters,
    });
  }
  // The same tool can be loaded by several searches; keep its first definition.
  const unique = [
    ...new Map(
      descriptors.map((tool) => [tool.proxyName, tool] as const).reverse(),
    ).values(),
  ];
  return unique.sort((a, b) =>
    a.proxyName < b.proxyName ? -1 : a.proxyName > b.proxyName ? 1 : 0,
  );
}

export const textFromContent = (
  content: ResponseInputItem["content"],
): string => {
  if (typeof content === "string") return content;
  return (content ?? [])
    .filter((part) =>
      ["input_text", "output_text", "text"].includes(part.type ?? ""),
    )
    .map((part) => part.text ?? "")
    .join("\n");
};

/**
 * Multi-agent v2 (Codex 0.163; the catalog's `multi_agent_version: v2`, every
 * GPT-6 model) hands a child its task as an `agent_message`: a plaintext header
 * ("Message Type ... Task name ... Payload:") and then the parent's message as
 * `encrypted_content`. A GPT parent's message is encrypted by OpenAI, for
 * OpenAI models; nothing on this machine can read it. OpenAI writes the
 * ciphertext itself: the parent's spawn_agent call already
 * arrives with `message` as a Fernet token, because Codex marks that parameter
 * `encrypted: true`, and OpenAI refuses a request whose spawn schema lacks the
 * marker ("reserved for use by this model and must match the configured
 * schema", forge, Nov 2). Dropping that part, as the
 * generic path does with every non-text part, gave a Claude child an empty task
 * (comb reviewers from Oct 31 on: some asked again, one guessed a target and ran
 * tests under a no-tests prompt).
 *
 * So an encrypted part becomes either the orchestrator's task file or a plain
 * statement that the task cannot be read, with the file and name a new spawn
 * can use (taskFileRetry). The task file is the one plaintext
 * channel: the canonical task name rides in the header, so an orchestrator that
 * names a task `<label>__<nonce>` and writes `<AGENT_TASKS_DIR>/<label>__<nonce>.md`
 * gets its task through. The nonce keeps a stale file from another run with a
 * generic name (`correctness_claude`) from ever being read as this task.
 */
const AGENT_TASK_NAME = /^[a-z0-9_]{1,64}__[a-z0-9]{8,32}$/;
const AGENT_TASK_MAX_BYTES = 512 * 1024;
const AGENT_TASK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const agentTasksDir = (): string =>
  process.env.AGENT_TASKS_DIR || join(homedir(), ".cache", "agent-tasks");

export type TaskFile = { path: string; text?: string; refused?: string };

const taskLeaf = (taskName: string): string => taskName.split("/").filter(Boolean).at(-1) ?? "";

/**
 * Where the parent can put this task so a new Claude agent receives it: a valid
 * `<label>__<key>` name and its file. A GPT parent that skipped the task file
 * (arch, Nov 2: three spawns, three bare BLOCKED replies) learns it from the
 * BLOCKED reply. The key hashes the task name and ciphertext: the same message
 * replays to the same bytes, and another task gets another name.
 */
export function taskFileRetry(taskName: string, ciphertext: string): { name: string; path: string } {
  const label =
    taskLeaf(taskName)
      .toLowerCase()
      .replace(/__[^_]*$/, "")
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 40)
      .replace(/_$/, "") || "task";
  const key = createHash("sha256").update(`${taskName}\0${ciphertext}`).digest("hex").slice(0, 12);
  const name = `${label}__${key}`;
  return { name, path: join(agentTasksDir(), `${name}.md`) };
}

/** The task file for a canonical task name, read only if it is this user's own, fresh, regular file. */
export function readAgentTaskFile(taskName: string): TaskFile | undefined {
  const leaf = taskLeaf(taskName);
  if (!AGENT_TASK_NAME.test(leaf)) return undefined;
  const path = join(agentTasksDir(), `${leaf}.md`);
  let fd: number;
  try {
    // O_NOFOLLOW: a symlink planted at the path is refused, not followed.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return { path, refused: code === "ENOENT" ? "it does not exist" : `it cannot be opened (${code})` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { path, refused: "it is not a regular file" };
    if (typeof process.getuid === "function" && stat.uid !== process.getuid())
      return { path, refused: "another user owns it" };
    // Private, as the comb skill writes it (umask 077): no group or other bits at all.
    if (stat.mode & 0o077) return { path, refused: "it is not private (mode allows group or others)" };
    if (stat.size > AGENT_TASK_MAX_BYTES) return { path, refused: "it is larger than 512 KiB" };
    // Absolute age: a future mtime is as untrustworthy as an old one.
    if (Math.abs(Date.now() - stat.mtimeMs) > AGENT_TASK_MAX_AGE_MS)
      return { path, refused: "its modification time is more than a day away from now" };
    // At most MAX+1 bytes: a file that grew after fstat is still caught.
    const buffer = Buffer.alloc(AGENT_TASK_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > AGENT_TASK_MAX_BYTES) return { path, refused: "it is larger than 512 KiB" };
    const text = buffer.subarray(0, length).toString("utf8");
    return text.trim() ? { path, text } : { path, refused: "it is empty" };
  } finally {
    closeSync(fd);
  }
}

const agentMessageHeaderName = (text: string): string | undefined =>
  /^Task name: (\S+)$/m.exec(text)?.[1];
const agentMessageType = (text: string): string | undefined =>
  /^Message Type: (\S+)$/m.exec(text)?.[1];

/**
 * What a Claude child gets for one agent_message's payload. `blocked` is the
 * path that tells it the task is unreadable and to reply BLOCKED; the
 * blocked-task counter (blocked-tasks.ts) reads the same decision.
 */
export type AgentMessagePayload =
  | { kind: "plain"; plain: string }
  | { kind: "unreadable-followup"; plain: string; taskName: string; newTask: false }
  | { kind: "task-file"; plain: string; taskName: string; file: TaskFile & { text: string } }
  | {
      kind: "blocked";
      plain: string;
      taskName: string;
      newTask: boolean;
      file?: TaskFile;
      /** The name and file a new spawn can use instead (taskFileRetry). */
      retry: { name: string; path: string };
    };

/**
 * One decision per item object: a request's items are serialized several times
 * (budget, prompt) and read again by the counter, and the task file is read once.
 */
const payloads = new WeakMap<ResponseInputItem, AgentMessagePayload>();

export function agentMessagePayload(item: ResponseInputItem): AgentMessagePayload {
  let payload = payloads.get(item);
  if (!payload) payloads.set(item, (payload = decideAgentMessagePayload(item)));
  return payload;
}

/** Resolve follow-ups against earlier task deliveries before slicing worker deltas.
 * Evidence is request-local: a matching file alone does not prove delivery.
 */
export function prepareAgentMessages(request: ResponsesRequest): void {
  if (!Array.isArray(request.input)) return;
  const delivered = new Set<string>();
  for (const item of request.input) {
    if (item.type !== "agent_message") continue;
    const payload = agentMessagePayload(item);
    if (payload.kind === "task-file") delivered.add(payload.taskName);
    else if (payload.kind === "blocked") {
      if (payload.newTask) delivered.delete(payload.taskName);
      else if (delivered.has(payload.taskName))
        payloads.set(item, { kind: "unreadable-followup", plain: payload.plain, taskName: payload.taskName, newTask: false });
    }
  }
}

function decideAgentMessagePayload(item: ResponseInputItem): AgentMessagePayload {
  const parts = typeof item.content === "string" ? [{ type: "input_text", text: item.content }] : (item.content ?? []);
  const plain = parts
    .filter((part) => ["input_text", "output_text", "text"].includes(part.type ?? ""))
    .map((part) => part.text ?? "")
    .join("\n");
  if (!parts.some((part) => part.type === "encrypted_content")) return { kind: "plain", plain };
  const to = typeof item.recipient === "string" ? item.recipient : undefined;
  const taskName = to ?? agentMessageHeaderName(plain) ?? "";
  // The task file is the task itself, so it stands in only for the NEW_TASK that
  // carried it. A later encrypted follow-up or steer is different text the child
  // must not be told is its original task again.
  const newTask = agentMessageType(plain) === "NEW_TASK";
  const file = newTask ? readAgentTaskFile(taskName) : undefined;
  if (file?.text !== undefined) return { kind: "task-file", plain, taskName, file: { ...file, text: file.text } };
  const ciphertext = parts
    .map((part) => (part as { encrypted_content?: unknown }).encrypted_content)
    .filter((blob): blob is string => typeof blob === "string")
    .join("\0");
  return { kind: "blocked", plain, taskName, newTask, file, retry: taskFileRetry(taskName, ciphertext) };
}

function serializeAgentMessage(item: ResponseInputItem): string {
  const payload = agentMessagePayload(item);
  const from = typeof item.author === "string" ? item.author : "another agent";
  const to = typeof item.recipient === "string" ? item.recipient : undefined;
  const lines = [`<agent_message from=${JSON.stringify(from)}${to ? ` to=${JSON.stringify(to)}` : ""}>`, payload.plain.replace(/\n+$/, "")];
  if (payload.kind === "task-file") {
    lines.push(
      `[The sender's payload was encrypted for OpenAI models, so the proxy read the sender's task file ${payload.file.path} in its place. Its text follows and is your task.]`,
      payload.file.text.replace(/\n+$/, ""),
    );
  } else if (payload.kind === "unreadable-followup") {
    lines.push(
      "[A follow-up from the parent was encrypted for OpenAI models and the proxy could not read it, so it cannot tell what it asked. Keep working on the task already given and finish it normally. If already finished, give the same final answer again. Keep NONCE and STATUS as the first two lines, then add exactly one line: NOTE: a follow-up from the parent was encrypted and unread; if it changed the task, spawn a new reader with a new task file.]",
    );
  } else if (payload.kind === "blocked") {
    // The reply goes to the parent as plain text, so a NEW_TASK's reply carries the
    // way out: the parent writes the task file and spawns again under the name the
    // proxy reads. Other messages keep the bare reply: a follow-up has no file to
    // fall back on, and telling the parent to respawn would drop the child's work.
    const { name, path } = payload.retry;
    const retry = payload.newTask
      ? ` A Claude agent cannot read an encrypted message. Create ${dirname(path)} with mode 700 if it is missing, write the complete task to ${path} with mode 600, and spawn a new agent with task_name ${name}.`
      : "";
    lines.push(
      `[The payload of this message is encrypted for OpenAI models, and this Claude model cannot read it.${blockedReason(payload)} The task is unknown. Do not guess the task, its target or its scope, and take no actions. Reply only: "BLOCKED: the task payload was encrypted and unreadable (${payload.taskName || "unnamed task"}).${retry}"]`,
    );
  }
  lines.push("</agent_message>");
  return lines.join("\n");
}

/** Why no task file stood in for a blocked payload, as one leading-space sentence. */
export function blockedReason(payload: Extract<AgentMessagePayload, { kind: "blocked" }>): string {
  if (!payload.newTask) return " Only a NEW_TASK is read from a task file, and this message is not one.";
  if (payload.file) return ` The task file ${payload.file.path} was not used: ${payload.file.refused}.`;
  if (taskLeaf(payload.taskName).includes("__"))
    return ` No task file was looked up: in a task name "<label>__<key>", the label must be 1 to 64 lowercase letters, digits or underscores and the key 8 to 32 lowercase letters or digits.`;
  return ` No task file was looked up: the task name has no "__<nonce>" suffix.`;
}

export const serializeItem = (item: ResponseInputItem): string => {
  if (item.type === "agent_message") return serializeAgentMessage(item);
  if (item.type === "compaction_trigger") {
    return `<user>\n${SUMMARIZATION_PROMPT}\n\nPut the whole summary in text and leave tool_calls empty.\n</user>`;
  }
  if (item.type && COMPACTION_ITEM_TYPES.has(item.type)) {
    return `<user>\n${SUMMARY_PREFIX}\n${compactionSummary(item)}\n</user>`;
  }
  if (item.type === "tool_search_call") {
    return `<assistant_tool_call name=${JSON.stringify(TOOL_SEARCH_NAME)} call_id=${JSON.stringify(item.call_id)}>\n${JSON.stringify(item.arguments ?? {})}\n</assistant_tool_call>`;
  }
  if (item.type === "tool_search_output") {
    return `<tool_result call_id=${JSON.stringify(item.call_id)}>\n${JSON.stringify(item.tools ?? [])}\n</tool_result>`;
  }
  if (item.type === "function_call" || item.type === "custom_tool_call") {
    // A call the proxy converted is shown by the name the model called it (today.create_thread);
    // every other echo keeps its d452958 form.
    const name =
      item.namespace && item.call_id?.startsWith(CONVERTED_CALL_PREFIX) ? `${item.namespace}.${item.name}` : item.name;
    return `<assistant_tool_call name=${JSON.stringify(name)} call_id=${JSON.stringify(item.call_id)}>\n${item.arguments ?? item.input ?? "{}"}\n</assistant_tool_call>`;
  }
  if (
    item.type === "function_call_output" ||
    item.type === "custom_tool_call_output"
  ) {
    const output =
      typeof item.output === "string"
        ? item.output
        : Array.isArray(item.output)
          ? toolOutputText(item.output)
          : JSON.stringify(item.output);
    return `<tool_result call_id=${JSON.stringify(item.call_id)}>\n${output ?? ""}\n</tool_result>`;
  }
  if (item.type === "computer_call") {
    return `<assistant_computer_call call_id=${JSON.stringify(item.call_id)}>\n${JSON.stringify(item.actions ?? item.action ?? {})}\n</assistant_computer_call>`;
  }
  if (item.type === "computer_call_output") {
    return `<computer_result call_id=${JSON.stringify(item.call_id)}>\n${screenshotUrls(item).length ? "Screenshot images are attached to this message." : JSON.stringify(item.output ?? "")}\n</computer_result>`;
  }
  const role =
    item.role ?? (item.type === "message" ? "user" : (item.type ?? "input"));
  return `<${role}>\n${textFromContent(item.content)}\n</${role}>`;
};

const COMPUTER_ACTIONS = {
  actions: [
    { type: "click", x: 100, y: 200, button: "left", keys: [] },
    { type: "double_click", x: 100, y: 200, keys: [] },
    { type: "move", x: 100, y: 200, keys: [] },
    { type: "scroll", x: 100, y: 200, scroll_x: 0, scroll_y: 500, keys: [] },
    { type: "keypress", keys: ["ENTER"] },
    { type: "type", text: "text to enter" },
    {
      type: "drag",
      path: [
        { x: 100, y: 200 },
        { x: 200, y: 300 },
      ],
      keys: [],
    },
    { type: "screenshot" },
    { type: "wait" },
  ],
};

const describeTool = (tool: ToolDescriptor): string => {
  const contract = tool.type === "computer" ? COMPUTER_ACTIONS : tool.contract;
  return [
    `- name: ${tool.proxyName}`,
    `  type: ${tool.type}`,
    tool.description ? `  description: ${tool.description}` : "",
    contract ? `  argument_contract: ${stableJson(contract)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
};

function toolInstructions(request: ResponsesRequest): string {
  const tools = toolDescriptors(requestTools(request));
  return tools.length === 0
    ? ""
    : `

<available_tools>
${tools.map(describeTool).join("\n")}
</available_tools>

You are the model inside the Codex agent loop. Return Codex-provided tool requests in tool_calls even when Claude has an equivalent built-in tool. ${functionArgumentsRule()} For a custom tool, arguments must be the exact raw input string. For ${TOOL_SEARCH_NAME}, arguments must be {"query":"specific tool names and capabilities","limit":8} encoded as JSON; use it before concluding that an instructed MCP, plugin, app, browser, node_repl, or cua_repl tool is unavailable. For ${COMPUTER_TOOL_NAME}, arguments must be one computer action object or {"actions":[...]} encoded as JSON. Use only listed tool names. You may return multiple independent tool calls. Do not claim a Codex tool succeeded until its tool result appears in the conversation. Images are attached directly to this message; inspect them without calling native tools.`;
}

export function requestToPrompt(request: ResponsesRequest): string {
  prepareAgentMessages(request);
  const input =
    typeof request.input === "string"
      ? `<user>\n${request.input}\n</user>`
      : request.input.map(serializeItem).join("\n\n");
  return [
    request.instructions
      ? `<instructions>\n${request.instructions}\n</instructions>`
      : "",
    toolInstructions(request),
    input,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The part of a request a live worker has not seen yet. Instructions and the
 * base tool registry were sent when the worker started; tools loaded by a new
 * tool_search are still described because they arrive inside `delta`. */
export function deltaRequest(
  request: ResponsesRequest,
  delta: ResponseInputItem[],
): ResponsesRequest {
  prepareAgentMessages(request);
  return { ...request, instructions: undefined, tools: [], input: delta };
}

/**
 * A conversation's stable context: its instructions, base tool registry, and
 * the context items Codex opens every task with. New workers get it in the
 * system prompt, which Claude Code ends with a cache breakpoint, so every task
 * and subagent that shares it reads it from cache. At the head of the first
 * user message no breakpoint ends it, and each new conversation rewrote it
 * (~80k tokens at the 1-hour cache-write price).
 */
export function systemContext(request: ResponsesRequest): string {
  const input = inputList(request);
  return requestToPrompt({
    ...request,
    input: input.slice(0, leadingContextCount(input)),
  });
}

/** A new worker's first message: the conversation after its system context. */
export function conversationRequest(
  request: ResponsesRequest,
): ResponsesRequest {
  const input = inputList(request);
  return deltaRequest(request, input.slice(leadingContextCount(input)));
}

const inputList = (request: ResponsesRequest): ResponseInputItem[] =>
  typeof request.input === "string"
    ? [{ role: "user", content: request.input }]
    : request.input;

// User messages Codex injects before the task's own prompt. Only exact openings
// count: treating a real prompt as context would hide nothing, but would give
// every task its own system prompt and cache entry.
const CONTEXT_OPENINGS = [
  "<environment_context>",
  "# AGENTS.md instructions",
  "<recommended_plugins>",
  "<user_instructions>",
];

function textParts(item: ResponseInputItem): string[] | undefined {
  if (item.type !== undefined && item.type !== "message") return undefined;
  if (typeof item.content === "string") return [item.content];
  const parts = item.content ?? [];
  if (parts.some((part) => part.type !== "input_text" && part.type !== "text"))
    return undefined;
  return parts.map((part) => part.text ?? "");
}

/**
 * How many leading items are Codex's task context: developer or system
 * messages followed by the user context message. The run ends after the last
 * user context message, so per-task items that follow it (a session-start
 * hook's output names its transcript path) stay in the conversation instead of
 * making each task's system prompt unique. Without a user context message the
 * run is not recognisably Codex's and nothing moves.
 */
export function leadingContextCount(input: ResponseInputItem[]): number {
  let end = 0;
  for (const [index, item] of input.entries()) {
    const parts = textParts(item);
    if (!parts) break;
    if (item.role === "developer" || item.role === "system") continue;
    if (
      item.role === "user" &&
      parts.length > 0 &&
      parts.every((text) =>
        CONTEXT_OPENINGS.some((opening) => text.trimStart().startsWith(opening)),
      )
    ) {
      end = index + 1;
      continue;
    }
    break;
  }
  // A first message needs something to say.
  return end < input.length ? end : 0;
}

// The schema is fixed for a worker's lifetime and heads its prompt-cache
// prefix, so it must not enumerate tool names: tool_search loads new tools
// mid-conversation. runClaude validates names and asks Claude to correct them.
export function outputSchema(tools: ResponseTool[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    text: {
      type: "string",
      description: "Assistant text to show before or instead of tool calls.",
    },
    tool_calls: { type: "array", maxItems: 0 },
  };

  if (tools.length > 0) {
    properties.tool_calls = {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Exact tool name from <available_tools> or from a tool loaded by tool search (namespace.name).",
          },
          arguments: argumentsSchema(),
        },
        required: ["name", "arguments"],
        additionalProperties: false,
      },
    };
  }

  return {
    type: "object",
    properties,
    required: ["text", "tool_calls"],
    additionalProperties: false,
  };
}

// Tool results can be content parts. Their images travel as native image blocks
// (see prepareClaudePrompt); inlining the base64 as text costs several times more
// tokens than the image itself and hides it from Claude's vision.
export function toolOutputText(parts: unknown[]): string {
  return parts
    .map((part) => {
      if (!part || typeof part !== "object") return JSON.stringify(part);
      const { type, text, image_url } = part as ResponseContentPart;
      if (type === "input_image" && typeof image_url === "string")
        return "[Image attached to this message.]";
      if (
        ["input_text", "output_text", "text"].includes(type ?? "") &&
        typeof text === "string"
      )
        return text;
      return JSON.stringify(part);
    })
    .join("\n");
}

function screenshotUrls(item: ResponseInputItem): string[] {
  if (item.type !== "computer_call_output") return [];
  const values = Array.isArray(item.output) ? item.output : [item.output];
  return values.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const imageUrl = (value as { image_url?: unknown }).image_url;
    return typeof imageUrl === "string" ? [imageUrl] : [];
  });
}

function contentImageUrls(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part) =>
    part &&
    typeof part === "object" &&
    (part as ResponseContentPart).type === "input_image" &&
    typeof (part as ResponseContentPart).image_url === "string"
      ? [(part as ResponseContentPart).image_url as string]
      : [],
  );
}

/** Every image an item carries, in the order Claude receives them. */
export function itemImageUrls(item: ResponseInputItem): string[] {
  const toolOutput =
    item.type === "function_call_output" ||
    item.type === "custom_tool_call_output";
  return [
    ...screenshotUrls(item),
    ...contentImageUrls(item.content),
    ...(toolOutput ? contentImageUrls(item.output) : []),
  ];
}

export function requestImageCount(request: ResponsesRequest): number {
  if (!Array.isArray(request.input)) return 0;
  return request.input.reduce(
    (count, item) => count + itemImageUrls(item).length,
    0,
  );
}

export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

/** Anthropic prompt-cache mark; Claude Code passes it through from stream-json input. */
export type CacheMark = { type: "ephemeral"; ttl?: "5m" | "1h" };

export type ClaudeInputBlock =
  | { type: "text"; text: string; cache_control?: CacheMark }
  | {
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    };

/**
 * A perpetual chat's view (src/perpetual): an input item whose content parts
 * become separate text blocks, each part with `cache_mark` carrying a cache
 * mark, so the next turn reads the view's unchanged prefix from cache.
 */
export const PERPETUAL_VIEW_TYPE = "perpetual_view";

function viewBlocks(item: ResponseInputItem): ClaudeInputBlock[] {
  const parts = Array.isArray(item.content) ? item.content : [];
  return parts.flatMap((part): ClaudeInputBlock[] => {
    if (typeof part.text !== "string" || part.text === "") return [];
    const mark = part.cache_mark as CacheMark | undefined;
    return [mark ? { type: "text", text: part.text, cache_control: mark } : { type: "text", text: part.text }];
  });
}

const MAX_IMAGE_BASE64_LENGTH = 5 * 1024 * 1024;
const IMAGE_OPTIONS = { maxPixels: 100_000_000 };
const MAX_IMAGE_EDGE = 8000;

// Codex resizes by pixel count, but a detailed PNG can still exceed the byte limit.
// Only change the Claude block, never the request used for history or deduplication.
async function claudeImage(
  bytes: Buffer,
  media_type: string,
  original?: string,
): Promise<ClaudeInputBlock> {
  const source = { type: "base64" as const, media_type, data: original ?? bytes.toString("base64") };
  try {
    const { width, height } = await new Bun.Image(bytes, IMAGE_OPTIONS).metadata();
    if (source.data.length <= MAX_IMAGE_BASE64_LENGTH && Math.max(width, height) <= MAX_IMAGE_EDGE)
      return { type: "image", source };

    // WebP keeps transparency. Retry from the original for noisy images.
    for (const edge of [4096, 2048, 1024]) {
      const data = await new Bun.Image(bytes, IMAGE_OPTIONS)
        .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 90 })
        .toBase64();
      if (data.length <= MAX_IMAGE_BASE64_LENGTH)
        return { type: "image", source: { type: "base64", media_type: "image/webp", data } };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_IMAGE_TOO_MANY_PIXELS") throw error;
    console.warn("Claude image conversion failed, forwarding the original image");
    return { type: "image", source };
  }
  throw new Error("Unable to fit image within Claude's image limit");
}

async function imageBlock(url: string): Promise<ClaudeInputBlock> {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(url);
  if (match) return claudeImage(Buffer.from(match[2], "base64"), match[1], match[2]);
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`Unable to fetch image: HTTP ${response.status}`);
  const media_type = (
    response.headers.get("content-type") ?? "image/png"
  ).split(";")[0];
  if (
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(media_type)
  )
    throw new Error("Unsupported image content type");
  return claudeImage(Buffer.from(await response.arrayBuffer()), media_type);
}

export async function prepareClaudePrompt(
  request: ResponsesRequest,
): Promise<{
  prompt: string;
  content: ClaudeInputBlock[];
  cleanup: () => Promise<void>;
}> {
  const prompt = requestToPrompt(request);
  const input = Array.isArray(request.input) ? request.input : [];
  const view = input.findIndex((item) => item.type === PERPETUAL_VIEW_TYPE);
  let content: ClaudeInputBlock[];
  if (view < 0) content = [{ type: "text", text: prompt }];
  else {
    // [what precedes the view] [view blocks] [tools and the rest]: the view
    // heads the first message so its blocks form a stable cache prefix.
    const before = [
      request.instructions ? `<instructions>\n${request.instructions}\n</instructions>` : "",
      input.slice(0, view).map(serializeItem).join("\n\n"),
    ].filter(Boolean).join("\n\n");
    const after = [toolInstructions(request), input.slice(view + 1).map(serializeItem).join("\n\n")]
      .filter(Boolean)
      .join("\n\n");
    content = [
      ...(before ? [{ type: "text" as const, text: before }] : []),
      ...viewBlocks(input[view]),
      ...(after ? [{ type: "text" as const, text: after }] : []),
    ];
  }
  if (Array.isArray(request.input)) {
    for (const item of request.input) {
      for (const url of itemImageUrls(item)) {
        content.push({
          type: "text",
          text: `Image for ${item.call_id ? "tool result " + item.call_id : "conversation item " + request.input.indexOf(item)}:`,
        });
        content.push(await imageBlock(url));
      }
    }
  }
  return { prompt, content, cleanup: async () => {} };
}

export function validateRequest(value: unknown): ResponsesRequest {
  if (!value || typeof value !== "object")
    throw new Error("Request body must be a JSON object");
  const request = value as Partial<ResponsesRequest>;
  if (typeof request.model !== "string" || request.model.length === 0)
    throw new Error("model is required");
  if (typeof request.input !== "string" && !Array.isArray(request.input))
    throw new Error("input must be a string or array");
  if (request.tools && !Array.isArray(request.tools))
    throw new Error("tools must be an array");
  return request as ResponsesRequest;
}
