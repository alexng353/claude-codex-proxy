import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAccounts, observeRateLimit, resetAccountState } from "../src/accounts";
import { orderNotices } from "../src/account-order";
import { handleRequest } from "../src/app";
import { closeIdleWorkers } from "../src/claude";

// End to end through /v1/responses: the auto order moves new unpinned chats only.
let directory = "";
const saved: Record<string, string | undefined> = {};
function setEnv(key: string, value: string) {
  if (!(key in saved)) saved[key] = process.env[key];
  process.env[key] = value;
}
function unsetEnv(key: string) {
  if (!(key in saved)) saved[key] = process.env[key];
  delete process.env[key];
}
const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 365 * 86_400_000 } });

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "claude-codex-proxy-auto-order-routing-"));
  const base = join(directory, "claude-config");
  await mkdir(join(base, "projects"), { recursive: true });
  await writeFile(join(base, ".credentials.json"), LOGIN);
  const work = join(directory, "state", "accounts", "work");
  await mkdir(work, { recursive: true });
  await writeFile(join(work, ".credentials.json"), LOGIN);
  // No rate_limit_event: the readings the test sets stay the only ones.
  const mock = join(directory, "claude");
  await writeFile(mock, `#!/bin/sh
while IFS= read -r input; do
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"structured_output":{"text":"from-'"$(basename "$CLAUDE_CONFIG_DIR")"'","tool_calls":[]}}'
done
`);
  await chmod(mock, 0o755);
  setEnv("CLAUDE_BIN", mock);
  setEnv("CLAUDE_CONFIG_DIR", base);
  setEnv("PROXY_STATE_DIR", join(directory, "state"));
  setEnv("CLAUDE_ACCOUNT_ORDER", "work,default");
  // L3: through the helper, so afterAll restores what the caller had.
  unsetEnv("CLAUDE_ACCOUNT_WEEKLY_CAP");
  unsetEnv("CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY");
  unsetEnv("CLAUDE_ACCOUNT_AUTO_ORDER");
  resetAccountState();
});

afterAll(async () => {
  closeIdleWorkers();
  resetAccountState();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
});

async function turn(thread: string, input: string): Promise<string> {
  const response = await handleRequest(new Request("http://local/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sonnet", instructions: "auto-order", prompt_cache_key: thread, input }),
  }));
  expect(response.status).toBe(200);
  return ((await response.json()) as any).output[0].content[0].text;
}

test("a flip moves new unpinned chats; a chat pinned to the high account stays on it", async () => {
  const week = (utilization: number) => ({ status: "allowed", unifiedWindows: { seven_day: { utilization, resetsAt: Date.now() / 1000 + 86_400 } } });
  const account = (name: string) => listAccounts().find((a) => a.name === name)!;
  observeRateLimit(account("work"), week(0.5));
  observeRateLimit(account("default"), week(0.17));
  const pinned = crypto.randomUUID();
  expect(await turn(pinned, "before")).toBe("from-work");
  closeIdleWorkers();
  observeRateLimit(account("work"), week(0.91));
  expect(await turn(crypto.randomUUID(), "new chat")).toBe("from-claude-config");
  closeIdleWorkers();
  expect(await turn(pinned, "after")).toBe("from-work");
  expect(orderNotices()).toHaveLength(1);
});
