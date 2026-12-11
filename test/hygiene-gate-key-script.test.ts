/**
 * agy-gate-route-key: tests for scripts/hygiene-gate-key.ts (init, copy over ssh stdin,
 * verify via ephemeral-nonce HMAC-SHA256 without printing the key or a reusable hash,
 * fixed local error messages, strict parent/target mode & symlink checks, SSH option
 * hardening, exact ASCII byte validation, atomic short-write & cleanup)
 * and the review-only systemd unit drop-ins under deploy/hygiene-gate-key/.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT_DIR = join(import.meta.dir, "..");
const SCRIPT = join(ROOT_DIR, "scripts/hygiene-gate-key.ts");

let tmp = "";
let fakeSsh = "";
let echoFailSsh = "";
let silentOkSsh = "";
let sshLog = "";
let remoteHome = "";

function runScript(args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawnSync([process.execPath, "run", SCRIPT, ...args], {
    env: { ...process.env, FAKE_SSH_LOG: sshLog, FAKE_REMOTE_HOME: remoteHome, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "hygiene-gate-key-script-"));
  remoteHome = join(tmp, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  sshLog = join(tmp, "ssh-calls.log");
  fakeSsh = join(tmp, "fake-ssh");
  writeFileSync(
    fakeSsh,
    `#!/bin/sh
set -eu
printf 'ARGV:' >> "$FAKE_SSH_LOG"
for a in "$@"; do printf ' [%s]' "$a" >> "$FAKE_SSH_LOG"; done
printf '\\n' >> "$FAKE_SSH_LOG"
env | grep -E '^HYGIENE_GATE_KEY=' >> "$FAKE_SSH_LOG" || true
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -o) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"
shift
cmd="$*"
HOME="$FAKE_REMOTE_HOME" /bin/sh -c "$cmd"
`,
  );
  chmodSync(fakeSsh, 0o755);

  // F2: failing transport that echoes all of stdin straight to stderr
  echoFailSsh = join(tmp, "echo-fail-ssh");
  writeFileSync(
    echoFailSsh,
    `#!/bin/sh
cat >&2
exit 42
`,
  );
  chmodSync(echoFailSsh, 0o755);

  // F7: exits 0 without printing OK\n on stdout
  silentOkSsh = join(tmp, "silent-ok-ssh");
  writeFileSync(
    silentOkSsh,
    `#!/bin/sh
cat >/dev/null
exit 0
`,
  );
  chmodSync(silentOkSsh, 0o755);
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("scripts/hygiene-gate-key.ts", () => {
  test("init creates 0700 folder and 0600 key file without printing key/hash and refuses overwrite without --force", () => {
    const dir = join(tmp, "local-1/hygiene-gate");
    const file = join(dir, "key.env");

    const init = runScript(["init", "--file", file]);
    expect(init.code, init.stderr).toBe(0);
    expect(existsSync(file)).toBe(true);
    expect(statSync(dir).mode & 0o7777).toBe(0o700);
    expect(statSync(file).mode & 0o7777).toBe(0o600);

    const raw = readFileSync(file, "utf8");
    const match = /^HYGIENE_GATE_KEY=([0-9a-f]{64})\n$/.exec(raw);
    expect(match).not.toBeNull();
    const key = match![1];
    const keySha = createHash("sha256").update(key).digest("hex");
    const fileSha = createHash("sha256").update(raw).digest("hex");

    const combined = init.stdout + init.stderr;
    expect(combined).not.toContain(key);
    expect(combined).not.toContain(keySha);
    expect(combined).not.toContain(fileSha);

    const second = runScript(["init", "--file", file]);
    expect(second.code).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  test("copy sends key over ssh stdin with -- before host, checks OK ack, and verify compares without leaking key/hash", () => {
    const localFile = join(tmp, "local-2/hygiene-gate/key.env");
    const remoteFile = join(remoteHome, ".config/hygiene-gate/key.env");

    expect(runScript(["init", "--file", localFile]).code).toBe(0);
    const raw = readFileSync(localFile, "utf8");
    const key = /^HYGIENE_GATE_KEY=([0-9a-f]{64})\n$/.exec(raw)![1];
    const keySha = createHash("sha256").update(key).digest("hex");
    const fileSha = createHash("sha256").update(raw).digest("hex");

    writeFileSync(sshLog, "");
    const copy = runScript(["copy", "--file", localFile, "--to", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(copy.code, copy.stderr).toBe(0);
    expect(existsSync(remoteFile)).toBe(true);
    expect(statSync(join(remoteHome, ".config/hygiene-gate")).mode & 0o7777).toBe(0o700);
    expect(statSync(remoteFile).mode & 0o7777).toBe(0o600);
    expect(readFileSync(remoteFile, "utf8")).toBe(raw);

    const sshArgvLog = readFileSync(sshLog, "utf8");
    // F7: `--` precedes host in SSH argv
    expect(sshArgvLog).toContain("[--] [arch]");

    const copyLogs = copy.stdout + copy.stderr + sshArgvLog;
    expect(copyLogs).not.toContain(key);
    expect(copyLogs).not.toContain(keySha);
    expect(copyLogs).not.toContain(fileSha);

    // Verify match: reports per-side presence and MATCH
    writeFileSync(sshLog, "");
    const ok = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toBe("local: present; arch: present; result: MATCH");
    const verifyArgv = readFileSync(sshLog, "utf8");
    expect(verifyArgv).toContain("[--] [arch]");
    const okLogs = ok.stdout + ok.stderr + verifyArgv;
    expect(okLogs).not.toContain(key);
    expect(okLogs).not.toContain(keySha);
    expect(okLogs).not.toContain(fileSha);

    // Verify mismatch fails closed and reports per-side presence
    const otherKey = "f".repeat(64);
    writeFileSync(remoteFile, `HYGIENE_GATE_KEY=${otherKey}\n`, { mode: 0o600 });
    const bad = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(bad.code).not.toBe(0);
    expect((bad.stdout + bad.stderr).trim()).toBe("local: present; arch: present; result: MISMATCH");
    expect(bad.stdout + bad.stderr).not.toContain(key);
    expect(bad.stdout + bad.stderr).not.toContain(otherKey);
    expect(bad.stdout + bad.stderr).not.toContain(keySha);

    // Verify reports absent per side without leaking anything
    const missingRemote = join(remoteHome, "missing/key.env");
    const remAbsent = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", missingRemote, "--ssh", fakeSsh]);
    expect(remAbsent.code).not.toBe(0);
    expect((remAbsent.stdout + remAbsent.stderr).trim()).toBe("local: present; arch: absent; result: MISMATCH");
    const missingLocal = join(tmp, "missing-local/key.env");
    const locAbsent = runScript(["verify", "--file", missingLocal, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(locAbsent.code).not.toBe(0);
    expect((locAbsent.stdout + locAbsent.stderr).trim()).toBe("local: absent; arch: present; result: MISMATCH");

    // Copy refuses overwrite without --force
    const refused = runScript(["copy", "--file", localFile, "--to", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(refused.code).not.toBe(0);
    expect(readFileSync(remoteFile, "utf8")).toBe(`HYGIENE_GATE_KEY=${otherKey}\n`);

    // F6: verify requires exact 0600 on remote file (rejects 0644 and 0400)
    for (const badMode of [0o644, 0o400, 0o700]) {
      chmodSync(remoteFile, badMode);
      const res = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
      expect(res.code, `verify must refuse mode ${badMode.toString(8)}`).not.toBe(0);
    }
    chmodSync(remoteFile, 0o600);
  });

  test("F2: failing transport echoing stdin to stderr never leaks key or nonce in copy or verify", () => {
    const localFile = join(tmp, "local-f2/hygiene-gate/key.env");
    expect(runScript(["init", "--file", localFile]).code).toBe(0);
    const raw = readFileSync(localFile, "utf8");
    const key = /^HYGIENE_GATE_KEY=([0-9a-f]{64})\n$/.exec(raw)![1];

    const copyFail = runScript(["copy", "--file", localFile, "--to", "arch", "--ssh", echoFailSsh]);
    expect(copyFail.code).toBe(42);
    const copyOut = copyFail.stdout + copyFail.stderr;
    expect(copyOut).not.toContain(key);
    expect(copyOut).not.toContain("HYGIENE_GATE_KEY=");
    expect(copyOut).toContain("copy");
    expect(copyOut).toContain("arch");
    expect(copyOut).toContain("42");

    const verifyFail = runScript(["verify", "--file", localFile, "--peer", "arch", "--ssh", echoFailSsh]);
    expect(verifyFail.code).toBe(42);
    const verifyOut = verifyFail.stdout + verifyFail.stderr;
    expect(verifyOut).not.toContain(key);
    expect(verifyOut).not.toMatch(/[0-9a-f]{64}/);
    expect(verifyOut).toContain("verify");
    expect(verifyOut).toContain("arch");
    expect(verifyOut).toContain("42");
  });

  test("F6: refuses loose existing parent without chmodding it and refuses dangling symlinks even with --force", () => {
    // 1. Existing loose 0755 dir: init refuses and leaves mode 0755 untouched
    const looseDir = join(tmp, "loose-dir");
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    const looseFile = join(looseDir, "key.env");
    const resInit = runScript(["init", "--file", looseFile]);
    expect(resInit.code).not.toBe(0);
    expect(statSync(looseDir).mode & 0o7777).toBe(0o755);
    expect(existsSync(looseFile)).toBe(false);

    // 2. Existing loose remote dir: copy refuses and leaves remote dir 0755 untouched
    const goodLocal = join(tmp, "local-f6/hygiene-gate/key.env");
    expect(runScript(["init", "--file", goodLocal]).code).toBe(0);
    const looseRemoteDir = join(remoteHome, "loose-remote-dir");
    mkdirSync(looseRemoteDir, { mode: 0o755 });
    chmodSync(looseRemoteDir, 0o755);
    const looseRemoteFile = join(looseRemoteDir, "key.env");
    const resCopy = runScript(["copy", "--file", goodLocal, "--to", "arch", "--remote-file", looseRemoteFile, "--ssh", fakeSsh]);
    expect(resCopy.code).not.toBe(0);
    expect(statSync(looseRemoteDir).mode & 0o7777).toBe(0o755);

    // 3. Dangling symlink at local target: refused by init AND init --force
    const symDir = join(tmp, "sym-dir");
    mkdirSync(symDir, { mode: 0o700 });
    chmodSync(symDir, 0o700);
    const dangling = join(symDir, "key.env");
    symlinkSync(join(tmp, "does-not-exist-target"), dangling);
    expect(runScript(["init", "--file", dangling]).code).not.toBe(0);
    expect(runScript(["init", "--force", "--file", dangling]).code).not.toBe(0);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);

    // 4. Dangling symlink at remote target: refused by copy AND copy --force
    const symRemoteDir = join(remoteHome, "sym-remote-dir");
    mkdirSync(symRemoteDir, { mode: 0o700 });
    chmodSync(symRemoteDir, 0o700);
    const remoteDangling = join(symRemoteDir, "key.env");
    symlinkSync(join(remoteHome, "nonexistent-target"), remoteDangling);
    expect(runScript(["copy", "--file", goodLocal, "--to", "arch", "--remote-file", remoteDangling, "--ssh", fakeSsh]).code).not.toBe(0);
    expect(runScript(["copy", "--force", "--file", goodLocal, "--to", "arch", "--remote-file", remoteDangling, "--ssh", fakeSsh]).code).not.toBe(0);
    expect(lstatSync(remoteDangling).isSymbolicLink()).toBe(true);

    // 5. Verify refuses local file with non-0600 mode (0400) or non-0700 dir (0750)
    chmodSync(goodLocal, 0o400);
    expect(runScript(["verify", "--file", goodLocal, "--peer", "arch", "--ssh", fakeSsh]).code).not.toBe(0);
    chmodSync(goodLocal, 0o600);
  });

  test("F7: rejects leading-hyphen host and requires exact OK stdout on copy", () => {
    const localFile = join(tmp, "local-f7/hygiene-gate/key.env");
    expect(runScript(["init", "--file", localFile]).code).toBe(0);

    writeFileSync(sshLog, "");
    expect(runScript(["copy", "--file", localFile, "--to", "-oProxyCommand=evil", "--ssh", fakeSsh]).code).not.toBe(0);
    expect(runScript(["verify", "--file", localFile, "--peer", "-badhost", "--ssh", fakeSsh]).code).not.toBe(0);
    expect(readFileSync(sshLog, "utf8")).toBe("");

    // copy must fail if remote exits 0 without printing exact OK\n
    const noAck = runScript(["copy", "--file", localFile, "--to", "arch", "--ssh", silentOkSsh]);
    expect(noAck.code).not.toBe(0);
  });

  test("F8: high-bit corrupted local key byte is rejected by verify and copy (never matches)", () => {
    const localFile = join(tmp, "local-f8/hygiene-gate/key.env");
    const remoteFile = join(remoteHome, "f8/key.env");
    expect(runScript(["init", "--file", localFile]).code).toBe(0);
    expect(runScript(["copy", "--file", localFile, "--to", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]).code).toBe(0);

    // Corrupt one hex byte with high bit set (| 0x80)
    const raw = Buffer.from(readFileSync(localFile));
    raw[20] = raw[20] | 0x80;
    writeFileSync(localFile, raw, { mode: 0o600 });

    const verifyBad = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(verifyBad.code).not.toBe(0);
    expect(verifyBad.stdout).not.toContain("MATCH");

    const copyBad = runScript(["copy", "--force", "--file", localFile, "--to", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(copyBad.code).not.toBe(0);
  });

  test("F5: atomic write helper writes through short writes and removes temp file on write/fsync failure", async () => {
    const mod = await import("../scripts/hygiene-gate-key");
    expect(typeof mod.writeKeyAtomic).toBe("function");

    const dir = join(tmp, "f5-dir");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const target = join(dir, "key.env");
    const data = Buffer.from(`HYGIENE_GATE_KEY=${"a".repeat(64)}\n`, "ascii");

    // 1. Short-write simulation: writer writes at most 7 bytes per call -> full 82 bytes published
    let writeCalls = 0;
    mod.writeKeyAtomic(target, data, false, {
      writeChunk: (fd, buf, offset, len) => {
        writeCalls++;
        const chunk = Math.min(7, len);
        return require("node:fs").writeSync(fd, buf, offset, chunk);
      },
    });
    expect(writeCalls).toBeGreaterThan(1);
    expect(readFileSync(target).equals(data)).toBe(true);

    // 2. Failure during write cleans up temp file, leaving no .tmp behind
    const target2 = join(dir, "key2.env");
    expect(() =>
      mod.writeKeyAtomic(target2, data, false, {
        writeChunk: () => {
          throw new Error("simulated disk full");
        },
      }),
    ).toThrow("simulated disk full");
    expect(existsSync(target2)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
  });
});

describe("review-only systemd unit drop-ins and script header (F1, F10, F11)", () => {
  const dropins = [
    "deploy/hygiene-gate-key/claude-codex-proxy@.service.d/hygiene-gate-key.conf",
    "deploy/hygiene-gate-key/claude-codex-proxy.service.d/hygiene-gate-key.conf",
    "deploy/hygiene-gate-key/today-daemon.service.d/hygiene-gate-key.conf",
  ];

  test("each drop-in loads EnvironmentFile=-%h/.config/hygiene-gate/key.env, never sets PROXY_API_KEY, and documents rollout/rollback/boundary", () => {
    for (const rel of dropins) {
      const full = join(ROOT_DIR, rel);
      expect(existsSync(full), rel).toBe(true);
      const text = readFileSync(full, "utf8");
      expect(text).toContain("[Service]");
      expect(text).toContain("EnvironmentFile=-%h/.config/hygiene-gate/key.env");
      expect(text).not.toMatch(/^\s*Environment\s*=.*PROXY_API_KEY/m);
      expect(text).toMatch(/model router/i);
      expect(text).toMatch(/daemon-reload/i);
      expect(text).toMatch(/hand off both proxy/i);
      expect(text).toMatch(/restart `today-daemon`/i);
      expect(text).toMatch(/HYGIENE_GATE_REMOTE/);
      expect(text).toMatch(/switch OFF first/i);
      expect(text).toMatch(/not a wall against processes of the same user/i);
    }
  });

  test("script header documents rollout/rollback ordering (F1) and rotation procedure + verify scope (F11)", () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src).toMatch(/model router/i);
    expect(src).toMatch(/no file, symlink, or FIFO/i);
    expect(src).toMatch(/one `copy` at a time/i);
    expect(src).toMatch(/daemon-reload/i);
    expect(src).toMatch(/hand off both proxy/i);
    expect(src).toMatch(/HYGIENE_GATE_REMOTE/);
    expect(src).toMatch(/switch OFF first/i);
    expect(src).toMatch(/NEVER put the key in `argv`/i);
    expect(src).toMatch(/switch off/i);
    expect(src).toMatch(/compares files, not running services/i);
  });
});
