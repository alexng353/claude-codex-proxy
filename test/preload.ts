import { dlopen, FFIType } from "bun:ffi";
import { afterAll } from "bun:test";
import { constants, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Tests must never inherit live account or state paths, even without shell overrides.
// The default scratch is RAM-backed: the code under test fsyncs on every request
// (SQLite commits, the perpetual log), and on a disk shared with other jobs each
// fsync can take 20-500 ms, which pushed multi-turn tests past bun's 5 s timeout.
function defaultScratch(): string {
  for (const ram of [process.env.XDG_RUNTIME_DIR, "/dev/shm"])
    if (ram && existsSync(ram)) return join(ram, "claude-codex-proxy-tests");
  return join(homedir(), ".cache/claude-codex-proxy-tests");
}
const scratch = process.env.TMPDIR ?? defaultScratch();
mkdirSync(scratch, { recursive: true, mode: 0o700 });
const root = mkdtempSync(join(scratch, "proxy-tests-"));
// A run killed before its exit hook leaks this dir into RAM (5.8 GB of them at the Dec 6
// Forge I/O stall). today-tmpfs-test-sweep removes such a dir only once it can take this
// flock, which the kernel drops when this process ends however it ends. The fd stays open
// for the life of the run on purpose. Its own flock, not src/filelock, so no code under
// test can let it go.
const lease = openSync(join(root, ".lease"), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
const { flock } = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols;
if (flock(lease, 2 /* LOCK_EX */) !== 0) throw new Error(`test preload: cannot lock ${root}/.lease`);
writeSync(lease, String(process.pid));
process.env.TODAY_DAEMON_BIN = join(root, "test-only-today-daemon");
writeFileSync(process.env.TODAY_DAEMON_BIN, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
process.env.TMPDIR = root;
process.env.PROXY_STATE_DIR = join(root, "state");
process.env.XDG_STATE_HOME = join(root, "xdg-state");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
// Kept and refused proof photos must never land in Alex's real photo folder.
process.env.HYGIENE_PHOTO_DIR = join(root, "hygiene-photos");
// Bubble-only tools resolve the calling engine through Today's database; never the live one.
process.env.TODAY_DB_PATH = join(root, "no-today.sqlite");
for (const path of [process.env.PROXY_STATE_DIR, process.env.XDG_STATE_HOME, process.env.CLAUDE_CONFIG_DIR])
  mkdirSync(path, { recursive: true });
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
// A spawned test server must never deliver weigh-ins using a live agent token.
delete process.env.HYGIENE_CAIRN_AGENT_CONFIG;
// Shared scrubbers must not discover real credentials during fake CLI tests.
process.env.SECRET_SCRUB_FILES = "";
// bun test never fires process.on("exit") here (bun 1.4.3), so every run leaked this dir.
// afterAll in a preload runs once, after the last test file. A failed removal (a child
// still writing) must not fail the run: the lease lets today-tmpfs-test-sweep finish it.
afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    console.warn(`test preload: left ${root}: ${error}`);
  }
});
