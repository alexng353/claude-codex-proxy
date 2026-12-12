#!/usr/bin/env bun
/**
 * MCP server (stdio, JSON-RPC 2.0) for gym plans on the hygiene gate. Lets a
 * chat (Bubble) add, move, cancel and skip the sessions Alex tells it about. Hand
 * credit is deliberately absent: it stays on the CLI. Also serves the hygiene_*
 * tools (hygiene-mcp.ts): gate status and photo-day skips.
 *
 * Register in Codex: [mcp_servers.gym] command = "bun", args = ["<repo>/src/gym-mcp.ts"].
 */
import { askTodayBindGym, DEFAULT_BIND_TIMEOUT_MS, parseGymArgs, type BindClient } from "./gym-antigravity-bind";
import { describeReport, gymCall, startArg } from "./gym-client";
import { isValidEngineId } from "./hygiene-bubble";
import { callHygieneTool, HYGIENE_TOOL_NAMES, HYGIENE_TOOLS } from "./hygiene-mcp";

const WHEN =
  'Wall time "YYYY-MM-DD HH:MM" in the phone\'s current zone (e.g. "2026-11-04 18:00"; Vancouver unless Cairn reports another), or with a zone name for a time elsewhere ("2026-12-05 18:00 America/Vancouver"), or ISO with an offset. Must be in the future. The reply shows the zone when it isn\'t Vancouver.';

export const TOOLS = [
  {
    name: "gym_status",
    description:
      "Alex's planned gym sessions and what Uplifting reported: each plan's id, start, status (upcoming, in-progress, kept, missed, making-up, made-up, cancelled, paused, skipped) and deadline.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "gym_plan_add",
    description:
      "Plan a gym session Alex told you about. If he hasn't tapped Start in Uplifting at Gold's by start + grace, his hygiene gate locks until he logs a qualifying session or replies the lock's BYPASS phrase. Only add plans Alex stated.",
    inputSchema: {
      type: "object",
      properties: {
        start: { type: "string", description: WHEN },
        grace_min: { type: "integer", minimum: 0, maximum: 360, description: "Minutes after start before the gate locks (default 30)." },
        note: { type: "string", description: "Why or what, in Alex's words (logged)." },
      },
      required: ["start"],
      additionalProperties: false,
    },
  },
  {
    name: "gym_plan_move",
    description:
      "Move a plan at Alex's request. A plan for a later day can move to any future time. Today's plan moves only within today, at most twice a day (counting Alex's own MOVE replies), never while a Start at the gym is open; once it has started, only before its start-by time (start + grace). Past that it is a miss and can't move; if Alex has a real reason not to go (sick, injured), use gym_plan_skip.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, start: { type: "string", description: WHEN }, note: { type: "string" } },
      required: ["id", "start"],
      additionalProperties: false,
    },
  },
  {
    name: "gym_plan_cancel",
    description:
      "Cancel a plan at Alex's request. Before its start it is removed; after its start the cancel is logged but still counts as a miss.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, note: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "gym_plan_skip",
    description:
      "Excuse a plan so it is never a miss and never locks the gate, before or after its start. Use it only when you judge Alex's reason sound (sick, injured, an emergency), the same standard as a justified BYPASS ruling; a plain change of plans is a move or a cancel. Logged with your reason and shown in gate status.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        reason: { type: "string", description: "Why, in one line, e.g. 'Alex is sick (cough, fever), skip today's gym'." },
      },
      required: ["id", "reason"],
      additionalProperties: false,
    },
  },
] as const;

const by = () => process.env.GYM_BY || "mcp";

export async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const note = typeof args.note === "string" ? args.note : undefined;
  const result = (r: { status: number; body: any }) =>
    r.status >= 400 || r.body?.ok === false
      ? { text: r.body?.error ?? `failed (${r.status})`, isError: true }
      : { text: r.body?.message ? `${r.body.message} (plan ${r.body.plan?.id})` : describeReport(r.body), isError: false };
  switch (name) {
    case "gym_status":
      return result(await gymCall(""));
    case "gym_plan_add": {
      const start = startArg(String(args.start ?? ""));
      if (!start) return { text: `start must be ${WHEN}`, isError: true };
      return result(await gymCall("/plans", { start, by: by(), note, ...(args.grace_min !== undefined ? { grace_min: args.grace_min } : {}) }));
    }
    case "gym_plan_move": {
      const start = startArg(String(args.start ?? ""));
      if (!start) return { text: `start must be ${WHEN}`, isError: true };
      return result(await gymCall(`/plans/${encodeURIComponent(String(args.id ?? ""))}/move`, { start, by: by(), note }));
    }
    case "gym_plan_cancel":
      return result(await gymCall(`/plans/${encodeURIComponent(String(args.id ?? ""))}/cancel`, { by: by(), note }));
    case "gym_plan_skip": {
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (!reason) return { text: "a skip needs a reason", isError: true };
      return result(await gymCall(`/plans/${encodeURIComponent(String(args.id ?? ""))}/skip`, { by: by(), reason }));
    }
    default:
      return { text: `unknown tool ${name}`, isError: true };
  }
}

type Rpc = { jsonrpc: "2.0"; id?: number | string | null; method: string; params?: any };

export type GymServerOptions = {
  mode?: "codex" | "antigravity";
  socketPath?: string | null;
  configError?: string;
  bind?: BindClient;
  timeoutMs?: number;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function createGymHandler(options: GymServerOptions = {}): (message: Rpc) => Promise<object | null> {
  const antigravity = options.mode === "antigravity";
  const bindFn: BindClient | null =
    options.bind ??
    (options.socketPath ? () => askTodayBindGym(options.socketPath!, options.timeoutMs ?? DEFAULT_BIND_TIMEOUT_MS) : null);

  let boundThread: string | null = null;
  let revokedReason: string | null = null;
  let initPromise: Promise<string | null> | null = null;

  const revoke = (reason: string): null => {
    if (revokedReason === null) {
      revokedReason = reason;
      console.error(
        `gym-mcp: Antigravity attribution refused (${reason}); Bubble-only tools stay refused for the rest of this process`,
      );
    }
    return null;
  };

  const bindOnce = (): Promise<string | null> => {
    if (!initPromise) {
      initPromise = (async () => {
        if (options.configError) return revoke(options.configError);
        if (!bindFn) return revoke("no Today daemon binding socket (unattributed Antigravity gym MCP)");
        const res = await bindFn();
        if (!res.ok) return revoke(res.reason);
        if (!isValidEngineId(res.engineThreadId)) return revoke("Today daemon returned an invalid engine thread id");
        if (revokedReason !== null) return null;
        boundThread = res.engineThreadId;
        return boundThread;
      })();
    }
    return initPromise;
  };

  const stillBound = async (): Promise<string | null> => {
    const first = await bindOnce();
    if (!first || revokedReason !== null || !bindFn) return null;
    const res = await bindFn();
    if (!res.ok) return revoke(res.reason);
    if (res.engineThreadId !== first) return revoke(`binding switched to another chat (${res.engineThreadId})`);
    if (revokedReason !== null) return null;
    return first;
  };

  return async function handleMessage(message: Rpc): Promise<object | null> {
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id ?? null, result });
    if (message.id === undefined) return null; // notifications
    switch (message.method) {
      case "initialize": {
        const result: Record<string, unknown> = {
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "gym", version: "1.0.0" },
        };
        if (antigravity) {
          const thread = await bindOnce();
          result.gym = thread && revokedReason === null ? { boundEngineThread: thread } : { refused: revokedReason ?? "unbound" };
        }
        return reply(result);
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: [...TOOLS, ...HYGIENE_TOOLS] });
      case "tools/call": {
        if (
          antigravity &&
          (!isPlainObject(message.params) || (message.params._meta !== undefined && !isPlainObject(message.params._meta)))
        ) {
          return {
            jsonrpc: "2.0",
            id: message.id ?? null,
            error: { code: -32602, message: "invalid params: tools/call takes an object, and its _meta is an object" },
          };
        }
        try {
          const name = String(message.params?.name);
          const args = message.params?.arguments ?? {};
          if (HYGIENE_TOOL_NAMES.includes(name)) {
            // Under Codex, _meta.threadId is Codex's stamp. Under Antigravity,
            // never read host-supplied _meta: use only the daemon-bound chat.
            let meta: unknown;
            if (antigravity) {
              const thread = await stillBound();
              meta = thread ? { threadId: thread } : {};
            } else {
              meta = message.params?._meta;
            }
            const { text, isError, structuredContent } = await callHygieneTool(name, args, meta);
            return reply({ content: [{ type: "text", text }], isError, ...(structuredContent ? { structuredContent } : {}) });
          }
          const { text, isError } = await callTool(name, args);
          return reply({ content: [{ type: "text", text }], isError });
        } catch (error) {
          return reply({ content: [{ type: "text", text: `gate unreachable: ${(error as Error).message}` }], isError: true });
        }
      }
      default:
        return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } };
    }
  };
}

const defaultHandle = createGymHandler({ mode: "codex" });

export async function handle(message: Rpc): Promise<object | null> {
  return defaultHandle(message);
}

if (import.meta.main) {
  const cli = parseGymArgs(process.argv.slice(2));
  let buffer = "";
  process.stdin.setEncoding("utf8");
  if (cli.mode === "antigravity") {
    const dispatch = createGymHandler(cli);
    let queue: Promise<void> = Promise.resolve();
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        queue = queue
          .then(async () => {
            let message: Rpc;
            try {
              message = JSON.parse(line);
            } catch {
              process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
              return;
            }
            const response = await dispatch(message);
            if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
          })
          .catch((error) => {
            console.error(`gym-mcp: Antigravity stdin handler failed: ${(error as Error)?.message ?? String(error)}`);
          });
      }
    });
  } else {
    process.stdin.on("data", async (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: Rpc;
        try {
          message = JSON.parse(line);
        } catch {
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
          continue;
        }
        const response = await handle(message);
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
  }
}
