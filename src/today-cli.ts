import { homedir } from "node:os";
import { join } from "node:path";
import { STRIPPED_ENV } from "./claude-env";

export type CliResult = { ok: boolean; error: string; stdout: string };

/** The proxy's children never speak for a chat, and never carry subscription secrets. */
export function todayEnv(): Record<string, string | undefined> {
  const { CODEX_THREAD_ID: _thread, ...env } = process.env;
  for (const key of STRIPPED_ENV) delete env[key];
  return env;
}
export function todayDaemonBin(): string {
  return process.env.TODAY_DAEMON_BIN ?? join(homedir(), ".local/bin/today-daemon");
}
export function todaySocket(): string {
  return `/run/user/${process.getuid!()}/today/daemon.sock`;
}

async function drain(stream: ReadableStream<Uint8Array> | undefined | null | number, limit: number) {
  const reader = stream && typeof stream !== "number" ? stream.getReader() : undefined;
  const buffer = new Uint8Array(limit);
  let length = 0;
  const text = (async () => {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      const kept = value.subarray(0, buffer.length - length);
      buffer.set(kept, length);
      length += kept.length;
    }
    return new TextDecoder().decode(buffer.subarray(0, length));
  })();
  return { text, cancel: () => void reader?.cancel().catch(() => {}) };
}

/**
 * Run one command by the deadline. stderr keeps its first 64 KiB; stdout is read
 * only when asked for (ledger JSON), up to `stdoutLimit`.
 */
export async function runCli(
  args: string[],
  { input = "", deadline = Date.now() + 10_000, stdoutLimit = 0 }: { input?: string; deadline?: number; stdoutLimit?: number } = {},
): Promise<CliResult> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { ok: false, error: "", stdout: "" };
  const child = Bun.spawn(args, {
    env: todayEnv(), stdin: new TextEncoder().encode(input), stdout: stdoutLimit ? "pipe" : "ignore", stderr: "pipe",
  });
  const stderr = await drain(child.stderr, 64 * 1024);
  const stdout = await drain(stdoutLimit ? child.stdout : undefined, Math.max(stdoutLimit, 1));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<CliResult>(resolve => {
    timer = setTimeout(() => {
      // Killing the sender does not close a pipe inherited by its descendants.
      resolve({ ok: false, error: "", stdout: "" });
      child.kill("SIGKILL");
    }, remaining);
  });
  try {
    return await Promise.race([
      Promise.all([child.exited, stderr.text, stdout.text]).then(([code, error, out]) => ({ ok: code === 0, error, stdout: out })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    // Cancellation must not delay the deadline either.
    stderr.cancel();
    stdout.cancel();
  }
}
