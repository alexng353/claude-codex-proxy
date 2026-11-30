#!/usr/bin/env bun
/**
 * Sets Cairn's offline Screen Time passcode in one run (docs/hygiene-api.md "Screen Time
 * settings lock"). Run it on Forge, the gate's authority, once Alex has said yes:
 *
 *   bun run scripts/screen-time-passcode-provision.ts                  # the MacBook over ssh (default)
 *   bun run scripts/screen-time-passcode-provision.ts --host arch      # Arch, when he is home
 *   bun run scripts/screen-time-passcode-provision.ts --local          # op on this machine
 *   bun run scripts/screen-time-passcode-provision.ts --preflight      # checks that cannot prompt
 *   bun run scripts/screen-time-passcode-provision.ts --retry          # re-send a hash a failed POST kept
 *   --account <shorthand>   which 1Password account, if that machine has more than one
 *
 * 1. Generates a 10-digit code in this process, a 16-byte salt and PBKDF2-HMAC-SHA256 (600k).
 * 2. Pipes 1Password's Password template, the code inside, to `op item create --vault Private -`
 *    over ssh stdin. Never argv, stdout, a file or a log; op's own stdout (which echoes the item)
 *    goes to /dev/null on that machine. 1Password asks Alex for Touch ID there. The item's title
 *    carries the date and the salt's fingerprint, which Bubble sees too, so each one is unique.
 * 3. Only after op exits 0: POSTs kdf, iterations, digits, salt and hash to the proxy's local
 *    route. If op fails or is denied, nothing is posted and the code is dropped. If the POST
 *    fails, only the hash is kept (mode 600) for --retry. If op's outcome is unknown (a timeout,
 *    or any ssh failure, even one before op seems to have started: its start marker can be lost
 *    with the link), the hash is kept as unconfirmed: the item may exist, and --retry sends it
 *    only with --item-exists, after Alex has looked in 1Password.
 *
 * This script never prints the code. Alex reads it in 1Password (Private: no agent can fetch it).
 */
import { createHash, pbkdf2Sync, randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DIGITS = 10;
export const ITERATIONS = 600_000;
/** The ssh alias for Alex's MacBook (through Arch); it travels with him. */
const DEFAULT_HOST = "macbook";
const TITLE = "Cairn Screen Time passcode";
/** Long enough for Alex to find the laptop and approve; op itself also times out. */
const OP_TIMEOUT_MS = Number(process.env.PROVISION_OP_TIMEOUT_MS) || 10 * 60_000;
/** ssh's own failure, as opposed to the remote command's. */
const SSH_FAILED = 255;
/**
 * Printed to stderr on the remote side just before op runs. Only a hint in messages: ssh exit 255
 * without it may still follow an op that ran, since the marker can be lost with the link.
 */
const OP_START = "cairn-op-start";

type Options = {
  host: string | null; vault: string; title: string; account: string | null; proxy: string;
  retry: boolean; itemExists: boolean; preflight: boolean; stateDir: string;
};
type Payload = ReturnType<typeof hashCode>;
/** What a run keeps for --retry: never the code. */
type Kept = { payload: Payload; title: string; unconfirmed?: boolean };

function parse(argv: string[]): Options {
  const o: Options = {
    host: DEFAULT_HOST, vault: "Private", title: TITLE, account: null,
    proxy: process.env.PROVISION_PROXY_URL ?? "http://127.0.0.1:3456", retry: false, itemExists: false, preflight: false,
    stateDir: process.env.PROVISION_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "cairn-passcode-provision"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { const v = argv[++i]; if (!v || v.startsWith("--")) throw new Error(`${a} needs a value`); return v; };
    if (a === "--host") o.host = value();
    else if (a === "--local") o.host = null;
    else if (a === "--vault") o.vault = value();
    else if (a === "--title") o.title = value();
    else if (a === "--account") o.account = value();
    else if (a === "--proxy") o.proxy = value();
    else if (a === "--retry") o.retry = true;
    else if (a === "--item-exists") o.itemExists = true;
    else if (a === "--preflight") o.preflight = true;
    else throw new Error(`unknown argument ${a}`);
  }
  // These go into a remote shell command; keep them to plain words.
  for (const [k, v] of [["host", o.host ?? ""], ["vault", o.vault], ["title", o.title], ["account", o.account ?? ""]] as const)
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

/** Same as the proxy's `saltFingerprint` (src/hygiene-settings-lock.ts), which Bubble sees. */
export const fingerprint = (saltBase64: string) => createHash("sha256").update(saltBase64).digest("hex").slice(0, 8);

/** 1Password's built-in Password category template, filled in. */
function template(code: string, title: string): string {
  return JSON.stringify({
    title,
    category: "PASSWORD",
    fields: [
      { id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: code },
      {
        id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain",
        value: "Cairn's offline Screen Time passcode. Type it in Cairn > Settings > Screen Time lock > Use passcode only when you are offline. Every use and failed try is reported to Bubble with what you changed. Ten failed tries turn it off until Bubble resets it.",
      },
    ],
  });
}

/** `args` as local argv, or as one remote shell line for ssh. */
function opCommand(o: Options, args: string[], marker = false): string[] {
  if (o.host === null) return args;
  // Non-interactive ssh on a Mac doesn't load the profile. op is in ~/.local/bin on Alex's
  // MacBook (found 2026-11-30), elsewhere in Homebrew.
  const line = `export PATH=$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH; ${marker ? `echo ${OP_START} >&2; ` : ""}${args.map(a => `'${a}'`).join(" ")}`;
  return ssh(o, line);
}
// -T: no terminal, so nothing on the far side can echo the code piped to op's stdin.
const ssh = (o: Options, line: string) => ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", o.host!, line];

/** stderr can only carry op's own messages, but scrub digit runs anyway before showing it. */
export const scrub = (s: string) => s.replace(/\d{6,}/g, "[digits]").trim().split("\n").slice(-4).join("\n");

async function output(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out.trim(), err };
}

/** Nothing here reads an account, so nothing can prompt: no whoami, no account list, no item read. */
async function preflight(o: Options): Promise<number> {
  const where = o.host ?? "this machine";
  const version = await output(opCommand(o, ["op", "--version"]));
  console.log(version.code === 0 ? `op ${version.out} on ${where}` : `op --version failed on ${where} (${version.code}): ${scrub(version.err)}`);
  const help = await output(opCommand(o, ["op", "item", "create", "--help"]));
  console.log(help.code === 0 ? "op item create: available" : `op item create --help failed (${help.code}): ${scrub(help.err)}`);
  // The desktop app's "Integrate with 1Password CLI" switch, from the Linux app's settings only:
  // reading the Mac app's Group Containers folder can raise a macOS privacy prompt.
  const file = "$HOME/.config/1Password/settings/settings.json";
  const probe = `if [ -f "${file}" ]; then grep -o '"developers.cliSharedLockState.enabled": *[a-z]*' "${file}" || echo 'setting not found'; else echo 'not read (no Linux 1Password settings here; on a Mac, check Settings > Developer)'; fi`;
  const setting = await output(o.host === null ? ["sh", "-c", probe] : ssh(o, probe));
  console.log(`app integration: ${setting.out || "unknown"}`);
  const proxy = await lockLog(o);
  console.log(`proxy: ${proxy.text}`);
  return version.code === 0 && help.code === 0 && proxy.ok ? 0 : 1;
}

function headers(): Record<string, string> {
  const key = process.env.PROXY_API_KEY;
  return { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };
}

/** The proxy's local lock log: reachable, the key works, and whether a passcode is set. */
async function lockLog(o: Options): Promise<{ ok: boolean; text: string }> {
  try {
    const r = await fetch(`${o.proxy.replace(/\/+$/, "")}/hygiene/screen-time/lock`, { headers: headers(), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return { ok: false, text: `${r.status} from ${o.proxy}` };
    const p = ((await r.json()) as { passcode?: { configured?: boolean; generation?: number; salt_fingerprint?: string } }).passcode;
    return { ok: true, text: p?.configured ? `reachable; passcode generation ${p.generation} is set (salt ${p.salt_fingerprint})` : "reachable; no passcode yet" };
  } catch (error) {
    return { ok: false, text: `${o.proxy} unreachable: ${(error as Error).message}` };
  }
}

async function post(o: Options, payload: Payload): Promise<{ ok: true; generation: number } | { ok: false; error: string }> {
  try {
    const r = await fetch(`${o.proxy.replace(/\/+$/, "")}/hygiene/screen-time/passcode`, {
      method: "POST", headers: headers(), body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000),
    });
    const body = (await r.json().catch(() => ({}))) as { generation?: number; error?: string };
    return r.ok && typeof body.generation === "number" ? { ok: true, generation: body.generation } : { ok: false, error: `${r.status} ${body.error ?? ""}`.trim() };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

const pendingPath = (o: Options) => join(o.stateDir, "pending-hash.json");

function keep(o: Options, kept: Kept): void {
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  const tmp = `${pendingPath(o)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
  renameSync(tmp, pendingPath(o));
}

async function sendKept(o: Options, kept: Kept): Promise<number> {
  const r = await post(o, kept.payload);
  if (!r.ok) {
    console.error(`The proxy did not take the hash (${r.error}). It is kept in ${pendingPath(o)} (hash only); rerun with --retry.`);
    return 3;
  }
  rmSync(pendingPath(o), { force: true });
  console.log(`Passcode set: generation ${r.generation}, 1Password item "${kept.title}". Cairn gets the hash on its next status read.`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const o = parse(argv);
  if (o.preflight) return preflight(o);
  if (o.retry) {
    if (!existsSync(pendingPath(o))) { console.error("Nothing to retry."); return 1; }
    const kept = JSON.parse(readFileSync(pendingPath(o), "utf8")) as Kept;
    if (kept.unconfirmed && !o.itemExists) {
      console.error(`It is not known whether 1Password saved "${kept.title}". If that item is in ${o.vault}, rerun with --retry --item-exists. If not, move ${pendingPath(o)} away and run again.`);
      return 4;
    }
    return sendKept(o, kept);
  }
  if (existsSync(pendingPath(o))) {
    console.error(`A hash from an earlier run is waiting in ${pendingPath(o)}; its 1Password item may exist. Run --retry, or move that file away to make a new passcode.`);
    return 1;
  }
  let code = generateCode();
  const payload = hashCode(code, randomBytes(16));
  const title = `${o.title} ${new Date().toISOString().slice(0, 10)} ${fingerprint(payload.salt)}`;
  const input = Buffer.from(template(code, title));
  // Drops this reference only: JavaScript strings can't be wiped. `input` is zeroed below.
  code = "";
  console.log(
    `Creating "${title}" in ${o.vault} (account: ${o.account ?? "the one op last signed in to; --account pins it"}) ` +
    `on ${o.host ?? "this machine"}; approve the 1Password prompt there.`);
  const cmd = opCommand(o, ["op", "item", "create", "--vault", o.vault, ...(o.account ? ["--account", o.account] : []), "-"], true);
  // Remote: op's stdout is dropped on that side; local: here.
  if (o.host !== null) cmd[cmd.length - 1] += " >/dev/null";
  // Kept as unconfirmed before op starts: if this process dies while op runs, the item may
  // exist and its hash is still here. Cleared below once op's failure is known.
  keep(o, { payload, title, unconfirmed: true });
  const op = Bun.spawn(cmd, { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  op.stdin.write(input);
  await op.stdin.end();
  input.fill(0);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; op.kill(); }, OP_TIMEOUT_MS);
  const [exit, rawErr] = await Promise.all([op.exited, new Response(op.stderr).text()]);
  clearTimeout(timer);
  const started = o.host === null || rawErr.includes(OP_START);
  const err = rawErr.split("\n").filter(l => l.trim() !== OP_START).join("\n");
  // Killed, or ssh itself failed: op may have saved the item before the link went. Without the
  // start marker op probably never ran, but a lost marker looks the same, so the hash stays.
  if (timedOut || op.signalCode || (o.host !== null && exit === SSH_FAILED)) {
    const why = timedOut ? "timed out" : op.signalCode ?? `ssh exit ${exit}${started ? "" : "; op may not have started"}`;
    console.error(
      `op's outcome is unknown (${why}): "${title}" may exist in 1Password. Nothing was sent to the proxy. ` +
      `Check 1Password before --retry --item-exists; the hash is kept in ${pendingPath(o)} (hash only).${err.trim() ? `\n${scrub(err)}` : ""}`);
    return 4;
  }
  if (exit !== 0) {
    rmSync(pendingPath(o), { force: true });
    console.error(`op item create failed (${exit}); nothing was sent to the proxy and the code is gone.${err.trim() ? `\n${scrub(err)}` : ""}`);
    return 2;
  }
  // Kept before sending, so a crash mid-POST still leaves something to retry.
  const kept: Kept = { payload, title };
  keep(o, kept);
  return sendKept(o, kept);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)).catch((error) => { console.error((error as Error).message); return 1; }));
