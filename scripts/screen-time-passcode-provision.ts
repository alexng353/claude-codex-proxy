#!/usr/bin/env bun
/**
 * Sets Cairn's offline Screen Time passcode in one run (docs/hygiene-api.md "Screen Time
 * settings lock"). Run it on Forge, the gate's authority, once Alex has said yes:
 *
 *   bun run scripts/screen-time-passcode-provision.ts                  # MacBook over ssh (default)
 *   bun run scripts/screen-time-passcode-provision.ts --host arch      # Arch, when he is home
 *   bun run scripts/screen-time-passcode-provision.ts --local          # op on this machine
 *   bun run scripts/screen-time-passcode-provision.ts --preflight      # op --version + the app setting, no prompt
 *   bun run scripts/screen-time-passcode-provision.ts --retry          # re-send a hash a failed POST kept
 *
 * 1. Generates a 10-digit code in this process, a 16-byte salt and PBKDF2-HMAC-SHA256 (600k).
 * 2. Pipes 1Password's Password template, the code inside, to `op item create --vault Private -`
 *    over ssh stdin. Never argv, stdout, a file or a log; op's own stdout (which echoes the item)
 *    goes to /dev/null. 1Password asks Alex for Touch ID on that machine.
 * 3. Only after op exits 0: POSTs kdf, iterations, digits, salt and hash to the proxy's local
 *    route. If op fails or is denied, nothing is posted and the code is dropped. If the POST
 *    fails, only the hash is kept (mode 600) for --retry.
 *
 * This script never prints the code. Alex reads it in 1Password (Private: no agent can fetch it).
 */
import { pbkdf2Sync, randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DIGITS = 10;
export const ITERATIONS = 600_000;
const DEFAULT_HOST = "alex@100.69.84.126";
const TITLE = "Cairn Screen Time passcode";
/** Long enough for Alex to find the phone and approve; op itself also times out. */
const OP_TIMEOUT_MS = 10 * 60_000;

type Options = { host: string | null; vault: string; title: string; proxy: string; retry: boolean; preflight: boolean; stateDir: string };

function parse(argv: string[]): Options {
  const o: Options = {
    host: DEFAULT_HOST, vault: "Private", title: TITLE,
    proxy: process.env.PROVISION_PROXY_URL ?? "http://127.0.0.1:3456", retry: false, preflight: false,
    stateDir: process.env.PROVISION_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "cairn-passcode-provision"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { const v = argv[++i]; if (!v || v.startsWith("--")) throw new Error(`${a} needs a value`); return v; };
    if (a === "--host") o.host = value();
    else if (a === "--local") o.host = null;
    else if (a === "--vault") o.vault = value();
    else if (a === "--title") o.title = value();
    else if (a === "--proxy") o.proxy = value();
    else if (a === "--retry") o.retry = true;
    else if (a === "--preflight") o.preflight = true;
    else throw new Error(`unknown argument ${a}`);
  }
  // These go into a remote shell command; keep them to plain words.
  for (const [k, v] of [["host", o.host ?? ""], ["vault", o.vault], ["title", o.title]] as const)
    if (!/^[A-Za-z0-9 @._:-]*$/.test(v)) throw new Error(`--${k} has characters this script does not quote`);
  return o;
}

/** A uniform code: each digit from the CSPRNG, leading zeros allowed. */
export function generateCode(): string {
  let code = "";
  for (let i = 0; i < DIGITS; i++) code += String(randomInt(0, 10));
  return code;
}

export function hashCode(code: string, salt: Buffer, iterations = ITERATIONS) {
  return { kdf: "pbkdf2-sha256", iterations, digits: code.length, salt: salt.toString("base64"), hash: pbkdf2Sync(code, salt, iterations, 32, "sha256").toString("base64") };
}

/** 1Password's built-in Password category template, filled in. */
function template(code: string, title: string): string {
  return JSON.stringify({
    title,
    category: "PASSWORD",
    fields: [
      { id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: code },
      {
        id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain",
        value: "Cairn's offline Screen Time passcode. Type it in Cairn > Settings > Bedtime · Screen Time > Use passcode only when you are offline. Every use and failed try is reported to Bubble with what you changed. Ten failed tries turn it off until Bubble resets it.",
      },
    ],
  });
}

/** `args` as local argv, or as one remote shell line for ssh. */
function opCommand(o: Options, args: string[]): string[] {
  if (o.host === null) return args;
  // Non-interactive ssh on a Mac doesn't load the profile; op lives in Homebrew there.
  const line = `export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH; ${args.map(a => `'${a}'`).join(" ")}`;
  return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", o.host, line];
}

/** stderr can only carry op's own messages, but scrub digit runs anyway before showing it. */
const scrub = (s: string) => s.replace(/\d{6,}/g, "[digits]").trim().split("\n").slice(-4).join("\n");

async function preflight(o: Options): Promise<number> {
  // Neither reads an account, so neither can prompt: no whoami, no account list.
  const version = Bun.spawn(opCommand(o, ["op", "--version"]), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(version.stdout).text()).trim();
  const code = await version.exited;
  console.log(code === 0 ? `op ${out} on ${o.host ?? "this machine"}` : `op --version failed (${code}): ${scrub(await new Response(version.stderr).text())}`);
  // The desktop app's "Integrate with 1Password CLI" switch; only that one key is read.
  const files = [
    "$HOME/Library/Group Containers/2BUA8C4S2C.com.1password/Library/Application Support/1Password/Data/settings/settings.json",
    "$HOME/.config/1Password/settings/settings.json",
  ];
  const probe = `for f in ${files.map(f => `"${f}"`).join(" ")}; do [ -f "$f" ] && { grep -o '"developers.cliSharedLockState.enabled": *[a-z]*' "$f" || echo 'setting not found'; exit 0; }; done; echo 'no 1Password settings file'`;
  const setting = Bun.spawn(o.host === null ? ["sh", "-c", probe] : ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", o.host, probe], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  console.log(`app integration: ${(await new Response(setting.stdout).text()).trim() || "unknown"}`);
  await setting.exited;
  return code === 0 ? 0 : 1;
}

async function post(o: Options, payload: ReturnType<typeof hashCode>): Promise<{ ok: true; generation: number } | { ok: false; error: string }> {
  const key = process.env.PROXY_API_KEY;
  try {
    const r = await fetch(`${o.proxy.replace(/\/+$/, "")}/hygiene/screen-time/passcode`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await r.json().catch(() => ({}))) as { generation?: number; error?: string };
    return r.ok && typeof body.generation === "number" ? { ok: true, generation: body.generation } : { ok: false, error: `${r.status} ${body.error ?? ""}`.trim() };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

const pendingPath = (o: Options) => join(o.stateDir, "pending-hash.json");

function keep(o: Options, payload: ReturnType<typeof hashCode>): void {
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  const tmp = `${pendingPath(o)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tmp, pendingPath(o));
}

async function sendKept(o: Options, payload: ReturnType<typeof hashCode>): Promise<number> {
  const r = await post(o, payload);
  if (!r.ok) {
    console.error(`The proxy did not take the hash (${r.error}). It is kept in ${pendingPath(o)} (hash only); rerun with --retry.`);
    return 3;
  }
  rmSync(pendingPath(o), { force: true });
  console.log(`Passcode set: generation ${r.generation}. Cairn gets the hash on its next status read.`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const o = parse(argv);
  if (o.preflight) return preflight(o);
  if (o.retry) {
    if (!existsSync(pendingPath(o))) { console.error("Nothing to retry."); return 1; }
    return sendKept(o, JSON.parse(readFileSync(pendingPath(o), "utf8")));
  }
  if (existsSync(pendingPath(o))) {
    console.error(`A hash from an earlier run is waiting in ${pendingPath(o)}: its 1Password item exists. Run --retry, or move that file away to make a new passcode.`);
    return 1;
  }
  let code = generateCode();
  const payload = hashCode(code, randomBytes(16));
  const input = Buffer.from(template(code, o.title));
  code = "";
  console.log(`Creating "${o.title}" in ${o.vault} on ${o.host ?? "this machine"}; approve the 1Password prompt there.`);
  const cmd = opCommand(o, ["op", "item", "create", "--vault", o.vault, "-"]);
  // Remote: op's stdout is dropped on that side; local: here.
  if (o.host !== null) cmd[cmd.length - 1] += " >/dev/null";
  const op = Bun.spawn(cmd, { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  op.stdin.write(input);
  await op.stdin.end();
  input.fill(0);
  const timer = setTimeout(() => op.kill(), OP_TIMEOUT_MS);
  const [exit, err] = await Promise.all([op.exited, new Response(op.stderr).text()]);
  clearTimeout(timer);
  if (exit !== 0) {
    console.error(`op item create failed (${exit}); nothing was sent to the proxy and the code is gone.${err.trim() ? `\n${scrub(err)}` : ""}`);
    return 2;
  }
  // Kept before sending, so a crash mid-POST still leaves something to retry.
  keep(o, payload);
  return sendKept(o, payload);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)).catch((error) => { console.error((error as Error).message); return 1; }));
