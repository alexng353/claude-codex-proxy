/**
 * The provisioning script end to end: a fake `op` behind a fake `ssh`, and the real proxy route
 * on a throwaway gate state. Nothing here reaches 1Password or Agent Gate: the fake ssh runs only
 * the script's own remote line, and only once `op` on PATH is the fake.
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
import { saltFingerprint } from "../src/hygiene-settings-lock";
import { fingerprint, scrub } from "../scripts/screen-time-passcode-provision";

const SCRIPT = join(import.meta.dir, "..", "scripts", "screen-time-passcode-provision.ts");
let dir: string;
let saved: Record<string, string | undefined>;
let proxy: ReturnType<typeof Bun.serve>;
let refusing: ReturnType<typeof Bun.serve>;
let posts: string[];

// ssh: log argv, then run the remote line here with stdin passed through, as over a real link.
// Sealed: it runs only a line the script built, after stripping its PATH prefix, and only with
// the fake op first on PATH, so a real op on this machine can never run. What the remote line
// prints comes back as over a real link and is also logged to ssh-stdout: for item create that
// must stay empty, because op's echo of the item has to end on the far side.
const FAKE_SSH = `#!/bin/sh
printf '%s\\n' "$@" >> "$FAKE_LOG/ssh-argv"
[ -n "$FAKE_SSH_FAIL" ] && { echo 'ssh: connect to host macbook port 22: Network is unreachable' >&2; exit 255; }
[ -n "$FAKE_SSH_HANG" ] && { cat > /dev/null; exec sleep 5; }
for last; do :; done
prefix='export PATH=$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH; '
case "$last" in
  "$prefix"*) line=\${last#"$prefix"} ;;
  'if [ -f '*) line=$last ;;
  *) echo 'fake ssh: not a line the script builds' >&2; exit 97 ;;
esac
[ "$(command -v op)" = "$FAKE_BIN/op" ] || { echo 'fake ssh: op on PATH is not the fake' >&2; exit 98; }
# FAKE_SSH_LOSE_ERR: op runs, but the link drops before its stderr (the start marker) gets back.
if [ -n "$FAKE_SSH_LOSE_ERR" ]; then sh -c "$line" > "$FAKE_LOG/ssh-stdout.$$" 2>/dev/null; else sh -c "$line" > "$FAKE_LOG/ssh-stdout.$$"; fi
code=$?
cat "$FAKE_LOG/ssh-stdout.$$"
cat "$FAKE_LOG/ssh-stdout.$$" >> "$FAKE_LOG/ssh-stdout"
rm "$FAKE_LOG/ssh-stdout.$$"
[ -n "$FAKE_SSH_DROP$FAKE_SSH_LOSE_ERR" ] && exit 255
exit $code
`;
// op: log argv; \`item create -\` keeps stdin as the vault item and echoes it, as op prints the item.
const FAKE_OP = `#!/bin/sh
printf '%s\\n' "$@" >> "$FAKE_LOG/op-argv"
if [ "$1" = "--version" ]; then echo 2.41.1; exit 0; fi
if [ "$1 $2 $3" = "item create --help" ]; then echo 'Usage: op item create [{ <itemJSON> | - }] [flags]'; exit 0; fi
if [ "$1 $2" = "item create" ]; then
  # What the script has kept while op runs, as it would be found after a crash here.
  [ -f "$PROVISION_STATE_DIR/pending-hash.json" ] && cp "$PROVISION_STATE_DIR/pending-hash.json" "$FAKE_LOG/pending-during-op"
  cat > "$FAKE_VAULT/item.json"
  cat "$FAKE_VAULT/item.json"
  [ -n "$FAKE_OP_DENY" ] && { rm "$FAKE_VAULT/item.json"; echo '[ERROR] 2026/11/29 authorization prompt dismissed (request 4815162342)' >&2; exit 1; }
  exit 0
fi
exit 9
`;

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
  writeFileSync(join(dir, "bin", "ssh"), FAKE_SSH);
  writeFileSync(join(dir, "bin", "op"), FAKE_OP);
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

function env(extra: Record<string, string> = {}, url = `http://127.0.0.1:${proxy.port}`) {
  return {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, FAKE_BIN: join(dir, "bin"), FAKE_LOG: join(dir, "log"), FAKE_VAULT: join(dir, "vault"),
    PROVISION_STATE_DIR: join(dir, "state"), PROVISION_PROXY_URL: url, PROXY_API_KEY: "local-test-key", ...extra,
  };
}
async function run(args: string[], extra: Record<string, string> = {}, url?: string) {
  const p = Bun.spawn([process.execPath, SCRIPT, ...args], { env: env(extra, url), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: stdout + stderr };
}
const read = (p: string) => existsSync(p) ? readFileSync(p, "utf8") : "";
const item = () => JSON.parse(read(join(dir, "vault", "item.json")));
const vaultCode = () => (item().fields as any[]).find(f => f.id === "password").value as string;
const pending = () => join(dir, "state", "pending-hash.json");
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
  // Over ssh to the MacBook alias, into Private, from stdin.
  const ssh = read(join(dir, "log", "ssh-argv"));
  expect(ssh.split("\n")).toContain("macbook");
  expect(ssh).toContain("BatchMode=yes");
  // No terminal on the far side, so nothing there can echo the piped code.
  expect(ssh.split("\n")).toContain("-T");
  expect(r.out).toContain("account: the one op last signed in to");
  expect(read(join(dir, "log", "op-argv")).trim().split("\n")).toEqual(["item", "create", "--vault", "Private", "-"]);
  // Nowhere else: not argv, not the script's output, not over the link (op's echo stays remote), not a file.
  expect(ssh).not.toContain(code);
  expect(read(join(dir, "log", "op-argv"))).not.toContain(code);
  expect(r.out).not.toContain(code);
  expect(existsSync(join(dir, "log", "ssh-stdout"))).toBe(true);
  expect(read(join(dir, "log", "ssh-stdout"))).toBe("");
  for (const f of filesUnder(dir)) if (!f.endsWith(join("vault", "item.json"))) expect(read(f)).not.toContain(code);
  expect(r.out).toContain("generation 1");
  expect(posts).toHaveLength(1);
  const body = JSON.parse(posts[0]);
  expect(Object.keys(body).sort()).toEqual(["digits", "hash", "iterations", "kdf", "salt"]);
  expect(body).toMatchObject({ kdf: "pbkdf2-sha256", iterations: 600_000, digits: 10 });
  expect(Buffer.from(body.salt, "base64")).toHaveLength(16);
  expect(body.hash).toBe(pbkdf2Sync(code, Buffer.from(body.salt, "base64"), 600_000, 32, "sha256").toString("base64"));
  expect(await phoneLock()).toMatchObject({ passcode: { ...body, generation: 1 } });
  expect(existsSync(pending())).toBe(false);
  // A unique title Alex can match with what Bubble sees.
  expect(fingerprint(body.salt)).toBe(saltFingerprint(body.salt));
  expect(item()).toMatchObject({ category: "PASSWORD", title: `Cairn Screen Time passcode ${new Date().toISOString().slice(0, 10)} ${saltFingerprint(body.salt)}` });
  expect(r.out).toContain(item().title);
});

test("op denied: nothing is posted and nothing is kept, and op's stderr is shown without digit runs", async () => {
  const r = await run([], { FAKE_OP_DENY: "1" });
  expect(r.code).toBe(2);
  expect(r.out).toContain("nothing was sent");
  expect(r.out).toContain("authorization prompt dismissed (request [digits])");
  expect(r.out).not.toContain("4815162342");
  expect(posts).toHaveLength(0);
  expect(existsSync(pending())).toBe(false);
  expect((await phoneLock()).passcode).toBeNull();
  // While op ran, the hash was already kept as unconfirmed, in case this process died then.
  expect(JSON.parse(read(join(dir, "log", "pending-during-op")))).toMatchObject({ unconfirmed: true });
  expect(scrub("a 123456 b 12345")).toBe("a [digits] b 12345");
});

test("proxy down: only the hash is kept, a rerun refuses to make a second code, --retry sends the kept hash", async () => {
  const r = await run([], {}, `http://127.0.0.1:${refusing.port}`);
  expect(r.code).toBe(3);
  const code = vaultCode();
  expect(statSync(pending()).mode & 0o777).toBe(0o600);
  const kept = JSON.parse(read(pending()));
  expect(read(pending())).not.toContain(code);
  expect(kept.title).toBe(item().title);
  expect(kept.payload.hash).toBe(pbkdf2Sync(code, Buffer.from(kept.payload.salt, "base64"), 600_000, 32, "sha256").toString("base64"));
  rmSync(join(dir, "log", "op-argv"));
  const again = await run([]);
  expect(again.code).toBe(1);
  expect(again.out).toContain("--retry");
  expect(existsSync(join(dir, "log", "op-argv"))).toBe(false);
  const retry = await run(["--retry"]);
  expect(retry.code).toBe(0);
  expect(JSON.parse(posts.at(-1)!)).toEqual(kept.payload);
  expect(existsSync(pending())).toBe(false);
  expect((await phoneLock()).passcode.hash).toBe(kept.payload.hash);
});

// ssh's exit 255 can't tell "never connected" from "dropped after op ran" (the start marker can be
// lost with the link), so both keep the hash unconfirmed rather than drop a code 1Password may hold.
test("ssh failing before op starts: nothing is posted, the hash is kept unconfirmed", async () => {
  const r = await run([], { FAKE_SSH_FAIL: "1" });
  expect(r.code).toBe(4);
  expect(r.out).toContain("op may not have started");
  expect(r.out).toContain("may exist in 1Password");
  expect(r.out).toContain("Network is unreachable");
  expect(posts).toHaveLength(0);
  expect(JSON.parse(read(pending())).unconfirmed).toBe(true);
  expect(existsSync(join(dir, "log", "op-argv"))).toBe(false);
  expect((await run(["--retry"])).code).toBe(4);
  expect(posts).toHaveLength(0);
});

for (const [what, extra] of [
  ["a timeout", { FAKE_SSH_HANG: "1", PROVISION_OP_TIMEOUT_MS: "300" }],
  ["ssh losing the link while op ran", { FAKE_SSH_DROP: "1" }],
  ["ssh losing the link and op's start marker after op saved the item", { FAKE_SSH_LOSE_ERR: "1" }],
] as const) {
  test(`op's outcome unknown after ${what}: the hash is kept unconfirmed and sent only once Alex says the item exists`, async () => {
    const r = await run([], extra);
    expect(r.code).toBe(4);
    expect(r.out).toContain("may exist in 1Password");
    expect(r.out).not.toContain("cairn-op-start");
    expect(posts).toHaveLength(0);
    const kept = JSON.parse(read(pending()));
    expect(kept.unconfirmed).toBe(true);
    expect(kept.title).toMatch(/^Cairn Screen Time passcode \d{4}-\d{2}-\d{2} [0-9a-f]{8}$/);
    const blind = await run(["--retry"]);
    expect(blind.code).toBe(4);
    expect(blind.out).toContain("--item-exists");
    expect(posts).toHaveLength(0);
    expect((await run(["--retry", "--item-exists"])).code).toBe(0);
    expect(JSON.parse(posts.at(-1)!)).toEqual(kept.payload);
  });
}

test("--host arch sends op to Arch; --account picks the account; a host it cannot quote is refused before anything runs", async () => {
  const pinned = await run(["--host", "arch", "--account", "my"]);
  expect(pinned.code).toBe(0);
  expect(pinned.out).toContain("(account: my)");
  expect(read(join(dir, "log", "ssh-argv")).split("\n")).toContain("arch");
  expect(read(join(dir, "log", "op-argv")).trim().split("\n")).toEqual(["item", "create", "--vault", "Private", "--account", "my", "-"]);
  rmSync(join(dir, "log"), { recursive: true });
  mkdirSync(join(dir, "log"));
  expect((await run(["--host", "bad;host"])).code).toBe(1);
  expect((await run(["--account", "a'b"])).code).toBe(1);
  expect(existsSync(join(dir, "log", "ssh-argv"))).toBe(false);
});

test("--local runs op on this machine without ssh", async () => {
  const r = await run(["--local"]);
  expect(r.code).toBe(0);
  expect(existsSync(join(dir, "log", "ssh-argv"))).toBe(false);
  expect(r.out).not.toContain(vaultCode());
});

test("--preflight runs only op --version and op item create --help, reads no Mac settings, and checks the proxy", async () => {
  const r = await run(["--preflight"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("op 2.41.1 on macbook");
  expect(r.out).toContain("op item create: available");
  expect(r.out).toContain("app integration: not read");
  expect(r.out).toContain("proxy: reachable; no passcode yet");
  expect(read(join(dir, "log", "op-argv")).trim().split("\n")).toEqual(["--version", "item", "create", "--help"]);
  expect(read(join(dir, "log", "ssh-argv"))).not.toMatch(/whoami|account|signin|Group Containers|Library/);
  expect(existsSync(join(dir, "vault", "item.json"))).toBe(false);
  expect(posts).toHaveLength(0);
  const down = await run(["--preflight"], {}, `http://127.0.0.1:${refusing.port}`);
  expect(down.code).toBe(1);
  expect(down.out).toContain("proxy: 503");
});

test("the fake ssh is sealed: a line the script didn't build, or a PATH without the fake op, never runs", async () => {
  const ssh = (line: string, path: string) => Bun.spawnSync([join(dir, "bin", "ssh"), "-o", "BatchMode=yes", "macbook", line], { env: { ...env(), PATH: path } }).exitCode;
  expect(ssh("'op' '--version'", env().PATH)).toBe(97);
  expect(ssh("export PATH=$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH; 'op' '--version'", "/usr/bin:/bin")).toBe(98);
  expect(ssh("export PATH=$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH; 'op' '--version'", env().PATH)).toBe(0);
});
