import { dlopen, FFIType } from "bun:ffi";
import { afterAll } from "bun:test";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmdirSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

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
const rootId = lstatSync(root, { bigint: true });
// A run killed before its exit hook leaks this dir into RAM (5.8 GB of them at the Dec 6
// Forge I/O stall). today-tmpfs-test-sweep removes such a dir only once it can take this
// flock, which the kernel drops when this process ends however it ends. The fd stays open
// for the life of the run on purpose. Its own flock, not src/filelock, so no code under
// test can let it go. Bun closes every fd but stdio in a child, so children do not hold it:
// a child that outlives a killed run is covered only by the sweep's 6 h idle rule.
// Linux only (the sweep runs on Forge and Arch); elsewhere there is no lease.
const LOCK_EX = 2;
const LOCK_NB = 4;
const flock = process.platform === "linux"
  ? dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock
  : undefined;
if (flock) {
  const lease = openSync(join(root, ".lease"), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
  if (flock(lease, LOCK_EX) !== 0) throw new Error(`test preload: cannot lock ${root}/.lease`);
  writeSync(lease, String(process.pid));
}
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

/**
 * Removes everything in `dir` but its own .lease, leaving alone any subtree whose .lease
 * a live process holds (a nested test run still going). True when nothing else is left.
 */
function clear(dir: string): boolean {
  let done = true;
  for (const name of readdirSync(dir)) {
    if (name === ".lease") continue;
    const path = join(dir, name);
    try {
      if (lstatSync(path).isDirectory()) done = removeTree(path) && done;
      else unlinkSync(path);
    } catch {
      done = false;
    }
  }
  return done;
}

/**
 * After a last rmdir failed with the .lease already gone (an entry made meanwhile, a parent
 * we cannot write): makes a .lease again, so the dir is not left as one the sweep never
 * touches. Only in that same dir: it is opened (no symlink), checked by dev and inode, and
 * the .lease is made through the open dir, so a rename or swap of the path after the check
 * cannot send it elsewhere (Linux: /proc/self/fd).
 */
function restoreLease(dir: string, id: { dev: bigint; ino: bigint }): boolean {
  let dfd: number | undefined;
  try {
    dfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const now = fstatSync(dfd, { bigint: true });
    if (now.dev !== id.dev || now.ino !== id.ino) return false;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    closeSync(openSync(`/proc/self/fd/${dfd}/.lease`, flags, 0o600));
    return true;
  } catch {
    return false;
  } finally {
    if (dfd !== undefined) closeSync(dfd);
  }
}

// Tests only (preload-lease.test.ts): one entry made right before the last rmdir of the named
// dir ("@root" for this run's root, else a dir name), so that rmdir fails with ENOTEMPTY at
// exactly that point. Read once and taken out of the environment, so nothing else sees it.
const lateEntryIn = process.env.PRELOAD_TEST_LATE_ENTRY;
delete process.env.PRELOAD_TEST_LATE_ENTRY;
function lateEntry(dir: string, isRoot: boolean) {
  if (lateEntryIn && (isRoot ? lateEntryIn === "@root" : basename(dir) === lateEntryIn))
    writeFileSync(join(dir, "late-entry"), "");
}

/** Removes `dir` unless a live process holds its .lease; its .lease goes last. */
function removeTree(dir: string): boolean {
  let id: { dev: bigint; ino: bigint };
  try {
    id = lstatSync(dir, { bigint: true });
  } catch {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, ".lease"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; // a symlink or worse: keep
  }
  try {
    if (fd !== undefined && flock && flock(fd, LOCK_EX | LOCK_NB) !== 0) return false; // a live run
    if (!clear(dir)) return false;
    if (fd === undefined) {
      rmdirSync(dir);
      return true;
    }
    unlinkSync(join(dir, ".lease"));
    try {
      lateEntry(dir, false);
      rmdirSync(dir);
    } catch {
      restoreLease(dir, id);
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// bun test never fires process.on("exit") here (bun 1.4.3), so every run leaked this dir.
// afterAll in a preload runs once, after the last test file. The root's .lease goes last
// and only when everything else went: a dir left without one is one the sweep never
// removes. Whatever stays (an entry that would not go, a nested run still going) keeps the
// lease (made again if the last rmdir fails after the lease went), so today-tmpfs-test-sweep
// finishes it later. It never fails the run.
afterAll(() => {
  let why = "a live nested run, or an entry that would not go; its .lease stays";
  try {
    if (clear(root)) {
      if (!flock) {
        rmdirSync(root);
        return;
      }
      unlinkSync(join(root, ".lease"));
      try {
        lateEntry(root, true);
        rmdirSync(root);
        return;
      } catch (error) {
        why = `${(error as NodeJS.ErrnoException).code} on the last rmdir; ` +
          (restoreLease(root, rootId) ? "its .lease was made again" : "its .lease could NOT be made again");
      }
    }
  } catch (error) {
    why = `cleanup failed: ${error}`;
  }
  console.warn(`test preload: left ${root} (${why})`);
});
