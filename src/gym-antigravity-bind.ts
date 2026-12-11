/**
 * Authenticated per-chat binding for gym-mcp under Antigravity (agy).
 *
 * Unlike Codex, agy stamps no `_meta.threadId` on extra MCP servers. When Today
 * launches gym for a Neon turn, it runs an execute-only copy of bun with
 * `--antigravity --socket <daemon.sock>` (or `--antigravity` alone when the
 * turn cannot bind). This module queries Today's daemon (`BindGymMcp`) over the
 * Unix socket; the daemon proves this process and its non-dumpable agy parent
 * from kernel state (SO_PEERPIDFD) and returns the chat's engine thread id.
 */
import { createConnection } from "node:net";
import { isValidEngineId } from "./hygiene-bubble";

export const GYM_MCP_CLIENT = "gym-mcp";
export const TODAY_PROTOCOL_VERSION = 3;
export const DEFAULT_BIND_TIMEOUT_MS = 5_000;
const MAX_LINE_BUFFER_BYTES = 1 << 20;

export type GymCliConfig =
  | { mode: "codex" }
  | { mode: "antigravity"; socketPath: string | null; configError?: string };

export function parseGymArgs(argv: readonly string[]): GymCliConfig {
  let antigravity = false;
  let socketPath: string | null = null;
  let seenSocket = false;
  let configError: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--antigravity") {
      antigravity = true;
    } else if (arg === "--socket") {
      if (seenSocket) {
        configError ??= "duplicate --socket flag";
      }
      seenSocket = true;
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        configError ??= "--socket requires a socket path";
      } else {
        socketPath = next;
        i++;
      }
    } else if (arg.startsWith("--socket=")) {
      if (seenSocket) {
        configError ??= "duplicate --socket flag";
      }
      seenSocket = true;
      const value = arg.slice("--socket=".length);
      if (!value) {
        configError ??= "--socket requires a non-empty path";
      } else {
        socketPath = value;
      }
    }
  }

  if (!antigravity) return { mode: "codex" };
  return {
    mode: "antigravity",
    socketPath: configError ? null : socketPath,
    ...(configError ? { configError } : {}),
  };
}

export type BindResult = { ok: true; engineThreadId: string } | { ok: false; reason: string };
export type BindClient = () => Promise<BindResult>;

/**
 * Ask Today's daemon which chat this non-dumpable gym MCP process belongs to.
 * Opens a short-lived Unix socket, sends `hello` (`client_name: "gym-mcp"`) and
 * `bind_gym_mcp`, ignores any intervening server push messages, and closes the
 * socket immediately after receiving the answer.
 */
export function askTodayBindGym(socketPath: string, timeoutMs = DEFAULT_BIND_TIMEOUT_MS): Promise<BindResult> {
  return new Promise((resolve) => {
    let settled = false;
    let helloOk = false;
    let buffer = "";
    const socket = createConnection(socketPath);
    socket.setEncoding("utf8");

    const finish = (result: BindResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, reason: `the Today daemon did not answer BindGymMcp within ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref?.();

    socket.on("connect", () => {
      const hello = JSON.stringify({
        id: 1,
        method: "hello",
        params: { protocol_version: TODAY_PROTOCOL_VERSION, client_name: GYM_MCP_CLIENT },
      });
      const bind = JSON.stringify({ id: 2, method: "bind_gym_mcp" });
      socket.write(`${hello}\n${bind}\n`);
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BUFFER_BYTES) {
        finish({ ok: false, reason: "Today daemon reply exceeded maximum buffer size" });
        return;
      }
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          finish({ ok: false, reason: "malformed JSON from Today daemon" });
          return;
        }
        if (msg?.type !== "response") continue;
        if (msg.id === 1) {
          if (msg.error) {
            finish({ ok: false, reason: String(msg.error.message ?? "Today daemon rejected hello") });
            return;
          }
          if (msg.ok?.kind !== "hello") {
            finish({ ok: false, reason: "unexpected hello answer from Today daemon" });
            return;
          }
          helloOk = true;
          continue;
        }
        if (msg.id === 2) {
          if (!helloOk) {
            finish({ ok: false, reason: "Today daemon answered BindGymMcp before hello" });
            return;
          }
          if (msg.error) {
            finish({ ok: false, reason: String(msg.error.message ?? "BindGymMcp refused") });
            return;
          }
          const thread = msg.ok?.kind === "mcp_bound" ? msg.ok.engine_thread_id : null;
          if (!isValidEngineId(thread)) {
            finish({ ok: false, reason: "unexpected answer to BindGymMcp" });
            return;
          }
          finish({ ok: true, engineThreadId: thread });
          return;
        }
      }
    });

    socket.on("error", (err: Error) => {
      finish({ ok: false, reason: `Today daemon socket error: ${err.message}` });
    });

    socket.on("close", () => {
      finish({ ok: false, reason: "Today daemon closed connection before answering BindGymMcp" });
    });
  });
}
