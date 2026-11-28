/**
 * The provisioning script end to end: a fake `op` behind a fake `ssh`, and the real proxy route
 * on a throwaway gate state. Nothing here reaches 1Password or Agent Gate.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { pbkdf2Sync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setAuthenticator } from "../src/hygiene-api";
import { emptyState } from "../src/hygiene";
import { resetGateCache, setGateDeps } from "../src/hygiene-gate";

const SCRIPT = join(import.meta.dir, "..", "scripts", "screen-time-passcode-provision.ts");
let dir: string;
let saved: Record<string, string | undefined>;
let proxy: ReturnType<typeof Bun.serve>;
let refusing: ReturnType<typeof Bun.serve>;
let posts: string[];

beforeAll(() => {
  proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => {
    if (new URL(req.url).pathname === "/hygiene/screen-time/passcode") posts.push(await req.clone().text());
    return handleRequest(req, "127.0.0.1");
  } });
  refusing = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "down" }, { status: 503 }) });
});
afterAll(() => { proxy.stop(true); refusing.stop(true); });

beforeEach(() => {
  saved = Object.fromEntries(["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "PROXY_STATE_DIR", "PROXY_API_KEY"].map(k => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "passcode-provision-"));
  for (const d of ["bin", "log", "vault", "state"]) mkdirSync(join(dir, d));
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.PROXY_API_KEY = "local-test-key";
  delete process.env.HYGIENE_GATE_REMOTE;
  resetGateCache();
  setGateDeps({ wake: async () => "sent" });
  writeFileSync(process.env.HYGIENE_GATE_STATE, JSON.stringify(emptyState(new Date(Date.now() + 86400_000).toISOString())));
  setAuthenticator(async token => token === "phone" ? { id: "phone", name: "phone", role: "phone" } : null);
  posts = [];
  // ssh: log argv, then run the remote line here (stdin passes through, as over a real link).
  writeFileSync(join(dir, "bin", "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "$FAKE_LOG/ssh-argv"\nfor last; do :; done\nexec sh -c "$last"\n`);
  // op: log argv; `item create -` keeps stdin as the vault item and echoes it, as op prints the item.
  writeFileSync(join(dir, "bin", "op"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "$FAKE_LOG/op-argv"\nif [ "$1" = "--version" ]; then echo 2.41.1; exit 0; fi\nif [ "$1 $2" = "item create" ]; then cat > "$FAKE_VAULT/item.json"; cat "$FAKE_VAULT/item.json"; [ -n "$FAKE_OP_DENY" ] && { rm "$FAKE_VAULT/item.json"; echo '[ERROR] authorization prompt dismissed' >&2; exit 1; }; exit 0; fi\nexit 9\n`);
  chmodSync(join(dir, "bin", "ssh"), 0o755);
  chmodSync(join(dir, "bin", "op"), 0o755);
});
afterEach(() => {
  setAuthenticator();
  setGateDeps({});
  resetGateCache();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], extra: Record<string, string> = {}, url = `http://127.0.0.1:${proxy.port}`) {
  const p = Bun.spawn([process.execPath, SCRIPT, ...args], {
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, FAKE_LOG: join(dir, "log"), FAKE_VAULT: join(dir, "vault"),
      PROVISION_STATE_DIR: join(dir, "state"), PROVISION_PROXY_URL: url, PROXY_API_KEY: "local-test-key", ...extra,
    },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: stdout + stderr };
}
const read = (p: string) => existsSync(p) ? readFileSync(p, "utf8") : "";
const vaultCode = () => (JSON.parse(read(join(dir, "vault", "item.json"))).fields as any[]).find(f => f.id === "password").value as string;
function filesUnder(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(e => e.isDirectory() ? filesUnder(join(root, e.name)) : [join(root, e.name)]);
}
async function phoneLock() {
  const r = await handleRequest(new Request("http://localhost/hygiene/api/v1/status", { headers: { authorization: "Bearer phone", "x-forwarded-for": "100.64.1.1" } }), "127.0.0.1");
  return ((await r.json()) as any).screen_time_lock;
}

test("one run: the code reaches only op's stdin; the proxy gets salt, hash and parameters; the phone gets them in status", async () => {
  const r = await run([]);
  expect(r.code).toBe(0);
  const code = vaultCode();
  expect(code).toMatch(/^\d{10}$/);
  const item = JSON.parse(read(join(dir, "vault", "item.json")));
  expect(item).toMatchObject({ title: "Cairn Screen Time passcode", category: "PASSWORD" });
  // Over ssh to the MacBook, into Private, from stdin.
  const ssh = read(join(dir, "log", "ssh-argv"));
  expect(ssh).toContain("alex@100.69.84.126");
  expect(ssh).toContain("BatchMode=yes");
  expect(read(join(dir, "log", "op-argv")).trim().split("\n")).toEqual(["item", "create", "--vault", "Private", "-"]);
  // Nowhere else: not argv, not the script's output (op echoed it; that went to /dev/null), not a file.
  expect(ssh).not.toContain(code);
  expect(read(join(dir, "log", "op-argv"))).not.toContain(code);
  expect(r.out).not.toContain(code);
  for (const f of filesUnder(dir)) if (!f.endsWith(join("vault", "item.json"))) expect(read(f)).not.toContain(code);
  expect(r.out).toContain("generation 1");
  expect(posts).toHaveLength(1);
  const body = JSON.parse(posts[0]);
  expect(Object.keys(body).sort()).toEqual(["digits", "hash", "iterations", "kdf", "salt"]);
  expect(body).toMatchObject({ kdf: "pbkdf2-sha256", iterations: 600_000, digits: 10 });
  expect(Buffer.from(body.salt, "base64")).toHaveLength(16);
  expect(body.hash).toBe(pbkdf2Sync(code, Buffer.from(body.salt, "base64"), 600_000, 32, "sha256").toString("base64"));
  expect(await phoneLock()).toMatchObject({ passcode: { ...body, generation: 1 } });
  expect(existsSync(join(dir, "state", "pending-hash.json"))).toBe(false);
});

test("op denied: nothing is posted and nothing is kept", async () => {
  const r = await run([], { FAKE_OP_DENY: "1" });
  expect(r.code).toBe(2);
  expect(r.out).toContain("nothing was sent");
  expect(r.out).toContain("authorization prompt dismissed");
  expect(posts).toHaveLength(0);
  expect(existsSync(join(dir, "state", "pending-hash.json"))).toBe(false);
  expect((await phoneLock()).passcode).toBeNull();
});

test("proxy down: only the hash is kept, a rerun refuses to make a second code, --retry sends the kept hash", async () => {
  const r = await run([], {}, `http://127.0.0.1:${refusing.port}`);
  expect(r.code).toBe(3);
  const code = vaultCode();
  const pending = join(dir, "state", "pending-hash.json");
  expect(statSync(pending).mode & 0o777).toBe(0o600);
  const kept = JSON.parse(read(pending));
  expect(read(pending)).not.toContain(code);
  expect(kept.hash).toBe(pbkdf2Sync(code, Buffer.from(kept.salt, "base64"), 600_000, 32, "sha256").toString("base64"));
  rmSync(join(dir, "log", "op-argv"));
  const again = await run([]);
  expect(again.code).toBe(1);
  expect(again.out).toContain("--retry");
  expect(existsSync(join(dir, "log", "op-argv"))).toBe(false);
  const retry = await run(["--retry"]);
  expect(retry.code).toBe(0);
  expect(JSON.parse(posts.at(-1)!)).toEqual(kept);
  expect(existsSync(pending)).toBe(false);
  expect((await phoneLock()).passcode.hash).toBe(kept.hash);
});

test("--host arch sends op to Arch; a host it cannot quote is refused before anything runs", async () => {
  expect((await run(["--host", "arch"])).code).toBe(0);
  expect(read(join(dir, "log", "ssh-argv")).split("\n")).toContain("arch");
  rmSync(join(dir, "log"), { recursive: true });
  mkdirSync(join(dir, "log"));
  expect((await run(["--host", "bad;host"])).code).toBe(1);
  expect(existsSync(join(dir, "log", "ssh-argv"))).toBe(false);
});

test("--local runs op on this machine without ssh", async () => {
  const r = await run(["--local"]);
  expect(r.code).toBe(0);
  expect(existsSync(join(dir, "log", "ssh-argv"))).toBe(false);
  expect(r.out).not.toContain(vaultCode());
});

test("--preflight runs only op --version and reads one setting: nothing that can prompt", async () => {
  const r = await run(["--preflight"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("op 2.41.1");
  expect(r.out).toContain("app integration:");
  expect(read(join(dir, "log", "op-argv")).trim()).toBe("--version");
  expect(read(join(dir, "log", "ssh-argv"))).not.toMatch(/whoami|account|signin|item/);
  expect(existsSync(join(dir, "vault", "item.json"))).toBe(false);
  expect(posts).toHaveLength(0);
});
