/**
 * agy-gate-route-key: tests for scripts/hygiene-gate-key.ts (init, copy over ssh stdin,
 * verify via ephemeral-nonce HMAC-SHA256 without printing the key or a reusable hash)
 * and the review-only systemd unit drop-ins under deploy/hygiene-gate-key/.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT_DIR = join(import.meta.dir, "..");
const SCRIPT = join(ROOT_DIR, "scripts/hygiene-gate-key.ts");

let tmp = "";
let fakeSsh = "";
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
  // Logs argv and env (excluding stdin), then executes the remote command locally with HOME=FAKE_REMOTE_HOME.
  writeFileSync(
    fakeSsh,
    `#!/bin/sh
set -eu
printf 'ARGV:' >> "$FAKE_SSH_LOG"
for a in "$@"; do printf ' [%s]' "$a" >> "$FAKE_SSH_LOG"; done
printf '\\n' >> "$FAKE_SSH_LOG"
env | grep -E '^HYGIENE_GATE_KEY=' >> "$FAKE_SSH_LOG" || true
# Skip ssh options (-o ..., -T, etc.), host, then run the remote command string via sh -c
while [ "$#" -gt 0 ]; do
  case "$1" in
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
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("scripts/hygiene-gate-key.ts", () => {
  test("init creates 0700 folder and 0600 key file without printing the key or a hash, and refuses overwrite without --force", () => {
    const dir = join(tmp, "local-1/hygiene-gate");
    const file = join(dir, "key.env");

    const init = runScript(["init", "--file", file]);
    expect(init.code, init.stderr).toBe(0);
    expect(existsSync(file)).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);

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

    // Refuses overwrite without --force
    const second = runScript(["init", "--file", file]);
    expect(second.code).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  test("copy sends key over ssh stdin only (never argv/env/output) and verify compares without leaking key or reusable hash", () => {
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
    expect(statSync(join(remoteHome, ".config/hygiene-gate")).mode & 0o777).toBe(0o700);
    expect(statSync(remoteFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(remoteFile, "utf8")).toBe(raw);

    const copyLogs = copy.stdout + copy.stderr + readFileSync(sshLog, "utf8");
    expect(copyLogs).not.toContain(key);
    expect(copyLogs).not.toContain(keySha);
    expect(copyLogs).not.toContain(fileSha);

    // Verify match
    writeFileSync(sshLog, "");
    const ok = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("MATCH");
    const okLogs = ok.stdout + ok.stderr + readFileSync(sshLog, "utf8");
    expect(okLogs).not.toContain(key);
    expect(okLogs).not.toContain(keySha);
    expect(okLogs).not.toContain(fileSha);

    // Verify mismatch fails closed
    const otherKey = "f".repeat(64);
    writeFileSync(remoteFile, `HYGIENE_GATE_KEY=${otherKey}\n`, { mode: 0o600 });
    const bad = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(bad.code).not.toBe(0);
    expect(bad.stdout + bad.stderr).toContain("MISMATCH");
    expect(bad.stdout + bad.stderr).not.toContain(key);
    expect(bad.stdout + bad.stderr).not.toContain(otherKey);
    expect(bad.stdout + bad.stderr).not.toContain(keySha);

    // Copy refuses overwrite without --force
    const refused = runScript(["copy", "--file", localFile, "--to", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(refused.code).not.toBe(0);
    expect(readFileSync(remoteFile, "utf8")).toBe(`HYGIENE_GATE_KEY=${otherKey}\n`);

    // Verify refuses loose permissions (0644) on remote file
    chmodSync(remoteFile, 0o644);
    const loose = runScript(["verify", "--file", localFile, "--peer", "arch", "--remote-file", remoteFile, "--ssh", fakeSsh]);
    expect(loose.code).not.toBe(0);
    expect(loose.stderr).toContain("0600");
    chmodSync(remoteFile, 0o600);
  });
});

describe("review-only systemd unit drop-ins", () => {
  const dropins = [
    "deploy/hygiene-gate-key/claude-codex-proxy@.service.d/hygiene-gate-key.conf",
    "deploy/hygiene-gate-key/claude-codex-proxy.service.d/hygiene-gate-key.conf",
    "deploy/hygiene-gate-key/today-daemon.service.d/hygiene-gate-key.conf",
  ];

  test("each drop-in loads EnvironmentFile=-%h/.config/hygiene-gate/key.env and never sets PROXY_API_KEY", () => {
    for (const rel of dropins) {
      const full = join(ROOT_DIR, rel);
      expect(existsSync(full), rel).toBe(true);
      const text = readFileSync(full, "utf8");
      expect(text).toContain("[Service]");
      expect(text).toContain("EnvironmentFile=-%h/.config/hygiene-gate/key.env");
      expect(text).not.toMatch(/^\s*Environment\s*=.*PROXY_API_KEY/m);
    }
  });
});
