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
 * Install, rollout, remote-change, and rollback ordering (F1):
 *   - Before creating the key, restart or confirm the Codex model router so it loads the
 *     updated `src/scrub.mjs`.
 *   - Before running `init` or `copy` on Forge and Arch (avoiding folder races and FIFO hangs):
 *     create/verify `~/.config/hygiene-gate` is a real 0700 directory owned by the current user,
 *     verify nothing exists at `~/.config/hygiene-gate/key.env` (no file, symlink, or FIFO),
 *     and run only one `copy` at a time.
 *   - Install the unit drop-ins only once the new build is the one running on that machine,
 *     for both proxy slots (claude-codex-proxy@a/b) and today-daemon. After
 *     `systemctl --user daemon-reload`, hand off both proxy slots (`proxy-handoff.sh --force`
 *     and let old slots drain) and restart `today-daemon`.
 *   - Before changing `HYGIENE_GATE_REMOTE`, turn the Antigravity gate switch OFF, restart or
 *     hand off the proxy, then turn the switch ON again so the handshake tests the new address.
 *   - Before a rollback to a build without this change: turn the switch OFF first, remove the
 *     drop-ins and run `systemctl --user daemon-reload`, then start the old build.
 *
 * Rotation procedure (F11):
 *   1. Switch off Antigravity hygiene admission on both machines.
 *   2. `init --force` on one machine.
 *   3. `copy --force --to <peer>` to the other machine (run one `copy` at a time).
 *   4. `verify --peer <peer>` (note: `verify` compares files, not running services).
 *   5. Hand off both proxies and let old slots drain (`proxy-handoff.sh --force`).
 *   6. Restart both `today-daemon` instances.
 *   7. Check authenticated `GET /native/v1/capabilities` on each machine's service port and
 *      require the full capabilities JSON — NEVER put the key in `argv` (e.g. feed the
 *      `Authorization` header over stdin via `curl -K -`, never `curl -H "Authorization: ..."`),
 *      or rely on step 8's switch-on handshake, which verifies both running services' keys.
 *   8. Switch on.
 *
 * Security properties:
 * - `init` generates 32 random bytes (64 lowercase hex chars), writes mode 0600 inside a 0700 folder
 *   with a full-write loop, single cleanup scope, and no-clobber atomic link (unless --force).
 * - `copy` streams raw file bytes over SSH stdin only (never argv, env, stdout, or stderr) and
 *   requires exact `OK\n` acknowledgement on stdout.
 * - `verify` generates a fresh ephemeral 32-byte random nonce in memory, sends only the nonce over
 *   SSH stdin, computes HMAC-SHA256(key, nonce) on each side, compares in constant time, and prints
 *   only per-side presence (present/absent) and MATCH or MISMATCH — never the key, nonce, or any hash.
 * - Peer stderr is never echoed; errors print fixed local text (operation, peer, exit status).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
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
const KEY_FILE_BYTES = "HYGIENE_GATE_KEY=".length + 64 + 1;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const REMOTE_PATH_RE = /^[~A-Za-z0-9._/@-]{1,512}$/;

const REMOTE_EXIT_REASON: Record<number, string> = {
  10: "remote key payload invalid",
  11: "remote key folder must be a 0700 directory owned by current user",
  12: "remote target is a symlink or not a regular file",
  13: "remote key file already exists (use --force to rotate)",
  14: "remote key file missing",
  15: "remote key file must be a 0600 regular file owned by current user",
  16: "remote nonce invalid",
  17: "remote key file has invalid format or byte length",
  255: "ssh transport error",
};

const REMOTE_COPY_PY = `
import errno, os, re, secrets, stat, sys
path = os.path.expanduser(sys.argv[1])
force = sys.argv[2] == "1"
raw = sys.stdin.buffer.read(257)
if len(raw) != 82 or any(b >= 0x80 for b in raw):
    sys.exit(10)
try:
    text = raw.decode("ascii")
except UnicodeDecodeError:
    sys.exit(10)
if not re.fullmatch(r"HYGIENE_GATE_KEY=[0-9a-f]{64}\\n", text) or text.encode("ascii") != raw:
    sys.exit(10)
uid = os.getuid()
parent = os.path.dirname(path)
if os.path.lexists(parent):
    st = os.lstat(parent)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or stat.S_IMODE(st.st_mode) != 0o700:
        sys.exit(11)
else:
    os.makedirs(parent, mode=0o700, exist_ok=True)
    st = os.lstat(parent)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
        sys.exit(11)
    if stat.S_IMODE(st.st_mode) != 0o700:
        os.chmod(parent, 0o700)
if os.path.lexists(path):
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        sys.exit(12)
    if not force:
        sys.exit(13)
tmp = f"{path}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
fd = None
created = False
try:
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    created = True
    view = memoryview(raw)
    written = 0
    while written < len(raw):
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError(errno.EIO, "short write")
        written += n
    os.fsync(fd)
    os.close(fd)
    fd = None
    if force:
        os.replace(tmp, path)
    else:
        os.link(tmp, path)
        os.unlink(tmp)
    created = False
except BaseException:
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
    if created and os.path.lexists(tmp):
        try:
            os.unlink(tmp)
        except OSError:
            pass
    raise
dfd = os.open(parent, os.O_RDONLY)
try:
    os.fsync(dfd)
finally:
    os.close(dfd)
sys.stdout.write("OK\\n")
`.trim();

const REMOTE_VERIFY_PY = `
import errno, hashlib, hmac, os, re, stat, sys
path = os.path.expanduser(sys.argv[1])
nonce_hex = sys.stdin.read(129).strip()
if not re.fullmatch(r"[0-9a-f]{64}", nonce_hex):
    sys.exit(16)
uid = os.getuid()
parent = os.path.dirname(path)
if not os.path.lexists(parent):
    sys.exit(14)
pst = os.lstat(parent)
if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode) or pst.st_uid != uid or stat.S_IMODE(pst.st_mode) != 0o700:
    sys.exit(11)
try:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
except OSError as e:
    if e.errno == errno.ENOENT:
        sys.exit(14)
    if e.errno == errno.ELOOP:
        sys.exit(12)
    raise
try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_uid != uid or stat.S_IMODE(fst.st_mode) != 0o600:
        sys.exit(15)
    raw = bytearray()
    while len(raw) <= 82:
        chunk = os.read(fd, 83 - len(raw))
        if not chunk:
            break
        raw.extend(chunk)
finally:
    os.close(fd)
raw_bytes = bytes(raw)
if len(raw_bytes) != 82 or any(b >= 0x80 for b in raw_bytes):
    sys.exit(17)
text = raw_bytes.decode("ascii")
m = re.fullmatch(r"HYGIENE_GATE_KEY=([0-9a-f]{64})\\n", text)
if not m or text.encode("ascii") != raw_bytes:
    sys.exit(17)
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

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

function currentUid(): number {
  return process.getuid ? process.getuid() : 0;
}

/**
 * Ensure `dir` is a private 0700 directory owned by the current user.
 * Never chmods an existing directory: refuses and leaves it untouched if its mode/owner/type is wrong (F6).
 */
function ensurePrivateDir(dir: string): void {
  const uid = currentUid();
  const existing = lstatOrNull(dir);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory() || existing.uid !== uid || (existing.mode & 0o7777) !== 0o700) {
      fail(`Key folder must be a 0700 directory owned by current user: ${dir}`, 4);
    }
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const created = lstatOrNull(dir);
  if (!created || created.isSymbolicLink() || !created.isDirectory() || created.uid !== uid) {
    fail(`Key folder is not a regular directory owned by current user: ${dir}`, 4);
  }
  if ((created.mode & 0o7777) !== 0o700) chmodSync(dir, 0o700);
}

/**
 * Atomically write `content` to `file` with mode 0600 using a full write loop and one cleanup
 * scope covering creation through publication (F5). Exported for unit testing.
 */
export function writeKeyAtomic(
  file: string,
  content: Buffer,
  force: boolean,
  hooks?: { writeChunk?: (fd: number, buf: Buffer, offset: number, length: number) => number },
): void {
  const dir = dirname(file);
  const writeChunk = hooks?.writeChunk ?? ((fd: number, buf: Buffer, offset: number, length: number) => writeSync(fd, buf, offset, length));
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    let offset = 0;
    while (offset < content.length) {
      const written = writeChunk(fd, content, offset, content.length - offset);
      if (!Number.isInteger(written) || written <= 0) throw new Error("short write");
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (force) {
      renameSync(tmp, file);
    } else {
      linkSync(tmp, file);
      unlinkSync(tmp);
    }
    created = false;
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    throw error;
  }
  const dfd = openSync(dir, "r");
  try {
    fsyncSync(dfd);
  } finally {
    closeSync(dfd);
  }
}

/**
 * Validate parent (0700 dir owned by current user) and open target with O_NOFOLLOW, validating
 * owner, exact 0600 mode, exact 82-byte ASCII round-trip on the opened fd (F6, F8).
 */
function tryReadLocalKey(file: string): { status: "present"; raw: Buffer; key: string } | { status: "absent" } {
  const uid = currentUid();
  const dir = dirname(file);
  const dst = lstatOrNull(dir);
  if (!dst) return { status: "absent" };
  if (dst.isSymbolicLink() || !dst.isDirectory() || dst.uid !== uid || (dst.mode & 0o7777) !== 0o700) {
    fail(`Local key folder must be a 0700 directory owned by current user: ${dir}`, 4);
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { status: "absent" };
    if (code === "ELOOP") fail(`Local key file must not be a symlink: ${file}`, 4);
    fail(`Cannot open local key file: ${file}`, 4);
  }
  let raw: Buffer;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.uid !== uid || (fst.mode & 0o7777) !== 0o600) {
      fail(`Local key file must be a 0600 regular file owned by current user: ${file}`, 4);
    }
    if (fst.size !== KEY_FILE_BYTES) {
      fail(`Local key file has invalid format or byte length: ${file}`, 5);
    }
    raw = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (raw.length !== KEY_FILE_BYTES || raw.some((b) => b >= 0x80)) {
    fail(`Local key file has invalid format or non-ASCII bytes: ${file}`, 5);
  }
  const text = raw.toString("ascii");
  const match = KEY_LINE.exec(text);
  if (!match || !Buffer.from(text, "ascii").equals(raw)) {
    fail(`Local key file has invalid format: ${file}`, 5);
  }
  return { status: "present", raw, key: match[1] };
}

function readLocalKey(file: string): { raw: Buffer; key: string } {
  const res = tryReadLocalKey(file);
  if (res.status === "absent") fail(`Local key file missing: ${file}`, 3);
  return { raw: res.raw, key: res.key };
}

function runSsh(sshBin: string, host: string, remoteCmd: string, stdinBytes: Buffer) {
  const { HYGIENE_GATE_KEY: _gateKey, ...env } = process.env;
  return Bun.spawnSync(
    [sshBin, "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host, remoteCmd],
    { env, stdin: stdinBytes, stdout: "pipe", stderr: "pipe" },
  );
}

function fixedRemoteError(op: "copy" | "verify", peer: string, exitCode: number): string {
  const reason = REMOTE_EXIT_REASON[exitCode] ?? "remote command failed";
  return `${op} on ${peer} failed (exit ${exitCode}): ${reason}`;
}

function cmdInit(file: string, force: boolean): void {
  ensurePrivateDir(dirname(file));
  // Use lstat so dangling symlinks are detected and refused even with --force (F6).
  const existing = lstatOrNull(file);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      fail(`Target is a symlink or not a regular file: ${file}`, 2);
    }
    if (!force) fail(`Refusing to overwrite existing key file: ${file} (use --force to rotate)`, 1);
  }
  const key = randomBytes(32).toString("hex");
  const content = Buffer.from(`HYGIENE_GATE_KEY=${key}\n`, "ascii");
  try {
    writeKeyAtomic(file, content, force);
  } catch {
    fail(`Could not install key file at ${file}`, 1);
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
    // F2: never echo peer stderr; print only fixed local text.
    fail(fixedRemoteError("copy", toHost, proc.exitCode ?? 1), proc.exitCode || 1);
  }
  if (proc.stdout.toString() !== "OK\n") {
    // F7: require exact OK acknowledgement on stdout.
    fail(`copy on ${toHost} failed: missing OK acknowledgement from remote installer`, 1);
  }
  process.stdout.write(`OK: copied hygiene gate key to ${toHost}:${remoteFile} over stdin (dir 0700, file 0600)\n`);
}

function cmdVerify(file: string, peer: string, remoteFile: string, sshBin: string): void {
  validateHost(peer);
  validateRemotePath(remoteFile);
  const local = tryReadLocalKey(file);
  const nonce = randomBytes(32);
  const remoteCmd = `python3 -c ${shellQuote(REMOTE_VERIFY_PY)} ${shellQuote(remoteFile)}`;
  const proc = runSsh(sshBin, peer, remoteCmd, Buffer.from(`${nonce.toString("hex")}\n`, "ascii"));
  if (proc.exitCode === 14) {
    fail(`local: ${local.status}; ${peer}: absent; result: MISMATCH`, 1);
  }
  if (proc.exitCode !== 0) {
    // F2: never echo peer stderr; print only fixed local text.
    fail(fixedRemoteError("verify", peer, proc.exitCode ?? 1), proc.exitCode || 1);
  }
  const remoteHex = proc.stdout.toString().trim();
  if (!/^[0-9a-f]{64}$/.test(remoteHex)) {
    fail(`verify on ${peer} failed: unexpected remote output`, 1);
  }
  if (local.status === "absent") {
    fail(`local: absent; ${peer}: present; result: MISMATCH`, 1);
  }
  const localMac = createHmac("sha256", Buffer.from(local.key, "ascii")).update(nonce).digest();
  const remoteMac = Buffer.from(remoteHex, "hex");
  if (remoteMac.length === localMac.length && timingSafeEqual(localMac, remoteMac)) {
    process.stdout.write(`local: present; ${peer}: present; result: MATCH\n`);
    return;
  }
  fail(`local: present; ${peer}: present; result: MISMATCH`, 1);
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
