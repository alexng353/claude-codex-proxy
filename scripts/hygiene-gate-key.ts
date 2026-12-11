#!/usr/bin/env bun
/**
 * Manage the dedicated HYGIENE_GATE_KEY env file for /native/v1/capabilities and /native/v1/admit*.
 *
 * Subcommands (one machine at a time; never prints the key or any reusable hash):
 *   bun run scripts/hygiene-gate-key.ts init [--file PATH] [--force]
 *   bun run scripts/hygiene-gate-key.ts copy --to <host> [--file PATH] [--remote-file PATH] [--force] [--ssh BIN]
 *   bun run scripts/hygiene-gate-key.ts verify --peer <host> [--file PATH] [--remote-file PATH] [--ssh BIN]
 *
 * Defaults:
 *   local file:  ~/.config/hygiene-gate/key.env   (dir 0700, file 0600)
 *   remote file: ~/.config/hygiene-gate/key.env   (resolved against remote $HOME)
 *
 * Security properties:
 * - `init` generates 32 random bytes (64 lowercase hex chars), writes mode 0600 inside a 0700 folder
 *   with no-clobber atomic link (unless --force), and never prints the key or a hash.
 * - `copy` streams the env file bytes over SSH stdin only (never argv, env, stdout, or stderr).
 * - `verify` generates a fresh ephemeral 32-byte random nonce in memory, sends only the nonce over
 *   SSH stdin, computes HMAC-SHA256(key, nonce) on each side, compares in constant time, and prints
 *   only MATCH or MISMATCH — never the key, nonce, or any hash.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_LOCAL_FILE = join(homedir(), ".config/hygiene-gate/key.env");
const DEFAULT_REMOTE_FILE = "~/.config/hygiene-gate/key.env";
const KEY_LINE = /^HYGIENE_GATE_KEY=([0-9a-f]{64})\n$/;
const HOST_RE = /^[A-Za-z0-9._@-]{1,128}$/;
const REMOTE_PATH_RE = /^[~A-Za-z0-9._/@-]{1,512}$/;

const REMOTE_COPY_PY = `
import os, re, secrets, stat, sys
path = os.path.expanduser(sys.argv[1])
force = sys.argv[2] == "1"
raw = sys.stdin.buffer.read()
if len(raw) > 256:
    sys.stderr.write("remote: input too large\\n")
    sys.exit(2)
try:
    text = raw.decode("ascii")
except UnicodeDecodeError:
    sys.stderr.write("remote: invalid encoding\\n")
    sys.exit(2)
if not re.fullmatch(r"HYGIENE_GATE_KEY=[0-9a-f]{64}\\n", text):
    sys.stderr.write("remote: invalid key file format\\n")
    sys.exit(2)
parent = os.path.dirname(path)
if os.path.lexists(parent):
    st = os.lstat(parent)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        sys.stderr.write("remote: parent is not a regular directory\\n")
        sys.exit(2)
    os.chmod(parent, 0o700)
else:
    os.makedirs(parent, mode=0o700, exist_ok=True)
    os.chmod(parent, 0o700)
if os.path.lexists(path):
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        sys.stderr.write("remote: target is not a regular file\\n")
        sys.exit(2)
    if not force:
        sys.stderr.write("remote: refusing to overwrite existing key file (use --force)\\n")
        sys.exit(1)
tmp = f"{path}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
try:
    os.write(fd, raw)
    os.fsync(fd)
finally:
    os.close(fd)
try:
    if force:
        os.replace(tmp, path)
    else:
        os.link(tmp, path)
        os.unlink(tmp)
except BaseException:
    if os.path.lexists(tmp):
        os.unlink(tmp)
    raise
dfd = os.open(parent, os.O_RDONLY)
try:
    os.fsync(dfd)
finally:
    os.close(dfd)
sys.stdout.write("OK\\n")
`.trim();

const REMOTE_VERIFY_PY = `
import hashlib, hmac, os, re, stat, sys
path = os.path.expanduser(sys.argv[1])
nonce_hex = sys.stdin.read().strip()
if not re.fullmatch(r"[0-9a-f]{64}", nonce_hex):
    sys.stderr.write("remote: invalid nonce\\n")
    sys.exit(2)
parent = os.path.dirname(path)
if not os.path.lexists(parent) or not os.path.lexists(path):
    sys.stderr.write("remote: key file missing\\n")
    sys.exit(3)
pst = os.lstat(parent)
if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode) or (pst.st_mode & 0o077) != 0:
    sys.stderr.write("remote: key folder must be a 0700 directory\\n")
    sys.exit(4)
fst = os.lstat(path)
if stat.S_ISLNK(fst.st_mode) or not stat.S_ISREG(fst.st_mode) or (fst.st_mode & 0o077) != 0:
    sys.stderr.write("remote: key file must be a 0600 regular file\\n")
    sys.exit(4)
with open(path, "r", encoding="ascii") as f:
    text = f.read(256)
m = re.fullmatch(r"HYGIENE_GATE_KEY=([0-9a-f]{64})\\n", text)
if not m:
    sys.stderr.write("remote: invalid key file format\\n")
    sys.exit(5)
mac = hmac.new(m.group(1).encode("ascii"), bytes.fromhex(nonce_hex), hashlib.sha256).hexdigest()
sys.stdout.write(mac + "\\n")
`.trim();

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

function validateHost(host: string): string {
  if (!HOST_RE.test(host)) fail(`Invalid SSH host: ${host}`, 2);
  return host;
}

function validateRemotePath(path: string): string {
  if (!REMOTE_PATH_RE.test(path) || path.includes("..")) fail(`Invalid remote path: ${path}`, 2);
  return path;
}

function ensurePrivateDir(dir: string): void {
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) fail(`Key folder is not a regular directory: ${dir}`, 2);
    chmodSync(dir, 0o700);
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}

function readLocalKey(file: string): { raw: Buffer; key: string } {
  const dir = dirname(file);
  if (!existsSync(dir) || !existsSync(file)) fail(`Local key file missing: ${file}`, 3);
  const dst = lstatSync(dir);
  if (dst.isSymbolicLink() || !dst.isDirectory() || (dst.mode & 0o077) !== 0) {
    fail(`Local key folder must be a 0700 directory: ${dir}`, 4);
  }
  const fst = lstatSync(file);
  if (fst.isSymbolicLink() || !fst.isFile() || (fst.mode & 0o077) !== 0) {
    fail(`Local key file must be a 0600 regular file: ${file}`, 4);
  }
  const raw = readFileSync(file);
  const text = raw.toString("ascii");
  const match = KEY_LINE.exec(text);
  if (!match) fail(`Local key file has invalid format: ${file}`, 5);
  return { raw, key: match[1] };
}

function runSsh(sshBin: string, host: string, remoteCmd: string, stdinBytes: Buffer) {
  const { HYGIENE_GATE_KEY: _gateKey, ...env } = process.env;
  return Bun.spawnSync(
    [sshBin, "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, remoteCmd],
    { env, stdin: stdinBytes, stdout: "pipe", stderr: "pipe" },
  );
}

function cmdInit(file: string, force: boolean): void {
  const dir = dirname(file);
  ensurePrivateDir(dir);
  if (existsSync(file)) {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) fail(`Target is not a regular file: ${file}`, 2);
    if (!force) fail(`Refusing to overwrite existing key file: ${file} (use --force to rotate)`, 1);
  }
  const key = randomBytes(32).toString("hex");
  const content = Buffer.from(`HYGIENE_GATE_KEY=${key}\n`, "ascii");
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (force) {
      renameSync(tmp, file);
    } else {
      linkSync(tmp, file);
      unlinkSync(tmp);
    }
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    fail(`Could not install key file: ${(error as Error).message}`, 1);
  }
  const dfd = openSync(dir, "r");
  try {
    fsyncSync(dfd);
  } finally {
    closeSync(dfd);
  }
  process.stdout.write(`OK: initialized hygiene gate key at ${file} (dir 0700, file 0600)\n`);
}

function cmdCopy(file: string, toHost: string, remoteFile: string, force: boolean, sshBin: string): void {
  validateHost(toHost);
  validateRemotePath(remoteFile);
  const { raw } = readLocalKey(file);
  const remoteCmd = `python3 -c ${shellQuote(REMOTE_COPY_PY)} ${shellQuote(remoteFile)} ${force ? "1" : "0"}`;
  const proc = runSsh(sshBin, toHost, remoteCmd, raw);
  if (proc.exitCode !== 0) {
    fail(`Copy to ${toHost} failed (exit ${proc.exitCode}): ${proc.stderr.toString().trim()}`, proc.exitCode || 1);
  }
  process.stdout.write(`OK: copied hygiene gate key to ${toHost}:${remoteFile} over stdin (dir 0700, file 0600)\n`);
}

function cmdVerify(file: string, peer: string, remoteFile: string, sshBin: string): void {
  validateHost(peer);
  validateRemotePath(remoteFile);
  const { key } = readLocalKey(file);
  const nonce = randomBytes(32);
  const localMac = createHmac("sha256", Buffer.from(key, "ascii")).update(nonce).digest();
  const remoteCmd = `python3 -c ${shellQuote(REMOTE_VERIFY_PY)} ${shellQuote(remoteFile)}`;
  const proc = runSsh(sshBin, peer, remoteCmd, Buffer.from(`${nonce.toString("hex")}\n`, "ascii"));
  if (proc.exitCode !== 0) {
    fail(`Verify on ${peer} failed (exit ${proc.exitCode}): ${proc.stderr.toString().trim()}`, proc.exitCode || 1);
  }
  const remoteHex = proc.stdout.toString().trim();
  if (!/^[0-9a-f]{64}$/.test(remoteHex)) {
    fail(`Verify on ${peer} returned unexpected output`, 1);
  }
  const remoteMac = Buffer.from(remoteHex, "hex");
  if (remoteMac.length === localMac.length && timingSafeEqual(localMac, remoteMac)) {
    process.stdout.write(`MATCH: local and ${peer} hold the same hygiene gate key (0700/0600)\n`);
    return;
  }
  fail(`MISMATCH: local and ${peer} hygiene gate keys differ`, 1);
}

function main(argv: string[]): void {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "-h") {
    process.stdout.write(
      "Usage:\n" +
        "  hygiene-gate-key.ts init [--file PATH] [--force]\n" +
        "  hygiene-gate-key.ts copy --to HOST [--file PATH] [--remote-file PATH] [--force] [--ssh BIN]\n" +
        "  hygiene-gate-key.ts verify --peer HOST [--file PATH] [--remote-file PATH] [--ssh BIN]\n",
    );
    process.exit(sub ? 0 : 2);
  }
  let file = DEFAULT_LOCAL_FILE;
  let remoteFile = DEFAULT_REMOTE_FILE;
  let host: string | undefined;
  let force = false;
  let sshBin = "ssh";
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => {
      const v = rest[++i];
      if (!v || v.startsWith("--")) fail(`${a} requires a value`, 2);
      return v;
    };
    if (a === "--file") file = next();
    else if (a === "--remote-file") remoteFile = next();
    else if (a === "--to" || a === "--peer") host = next();
    else if (a === "--force") force = true;
    else if (a === "--ssh") sshBin = next();
    else fail(`Unknown option: ${a}`, 2);
  }
  if (sub === "init") return cmdInit(file, force);
  if (sub === "copy") {
    if (!host) fail("copy requires --to HOST", 2);
    return cmdCopy(file, host, remoteFile, force, sshBin);
  }
  if (sub === "verify") {
    if (!host) fail("verify requires --peer HOST", 2);
    return cmdVerify(file, host, remoteFile, sshBin);
  }
  fail(`Unknown subcommand: ${sub}`, 2);
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
