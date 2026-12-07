import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
const roots = (dir: string) => readdirSync(dir).filter((n) => n.startsWith("proxy-tests-"));

/** A nested `bun test` over the given fixture files (name -> source), with TMPDIR at a fresh dir. */
function nested(files: Record<string, string>, env: Record<string, string> = {}) {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? "", "nested-"));
  const fx = join(scratch, "fx");
  mkdirSync(fx);
  for (const [name, source] of Object.entries(files)) writeFileSync(join(fx, name), source);
  const run = Bun.spawnSync([process.execPath, "test", ...Object.keys(files).map((n) => join(fx, n))], {
    cwd: repo,
    env: { ...process.env, TMPDIR: scratch, REPO: repo, ...env },
  });
  return { scratch, run, stderr: run.stderr.toString() };
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (check()) return true;
  return check();
}

// today-tmpfs-test-sweep removes a leaked proxy-tests-XXXXXX dir only once it can take
// the dir's .lease flock, so the preload must hold that lock for the whole run.
test("the preload holds a flock lease on its scratch dir while tests run", () => {
  const root = process.env.TMPDIR ?? "";
  expect(root).toMatch(/\/proxy-tests-[A-Za-z0-9]{6}$/);
  const lease = join(root, ".lease");
  expect(lstatSync(lease).isFile()).toBe(true);
  // Control: flock(1) can take a lock nobody holds, so a refusal below means busy.
  const free = join(root, "free-lock");
  writeFileSync(free, "");
  expect(Bun.spawnSync(["flock", "-n", free, "true"]).exitCode).toBe(0);
  expect(Bun.spawnSync(["flock", "-n", lease, "true"]).exitCode).toBe(1);
});

// bun test never fires process.on("exit") in a preload (bun 1.4.3), so every run used to
// leave its proxy-tests-XXXXXX dir behind, not only killed ones.
test("a clean run removes its scratch dir", () => {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? "", "nested-"));
  const fixture = join(scratch, "noop.test.ts");
  writeFileSync(fixture, 'import { test } from "bun:test";\ntest("noop", () => {});\n');
  const run = Bun.spawnSync([process.execPath, "test", fixture], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, TMPDIR: scratch },
  });
  expect(run.exitCode).toBe(0);
  expect(run.stderr.toString()).toContain("1 pass");
  expect(readdirSync(scratch).filter((n) => n.startsWith("proxy-tests-"))).toEqual([]);
}, 30_000);

test("afterAll runs once, after the last of two files", () => {
  const check = 'import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\n' +
    'test("the run\'s root is still there", () => expect(existsSync(process.env.TODAY_DAEMON_BIN ?? "")).toBe(true));\n';
  const { scratch, run, stderr } = nested({ "a.test.ts": check, "b.test.ts": check });
  expect(run.exitCode).toBe(0);
  expect(stderr).toContain("2 pass");
  expect(roots(scratch)).toEqual([]);
}, 30_000);

// A failed removal must leave the run's .lease (and so its root) behind: without the lease
// the sweep never touches the dir, so it would leak for good.
test("an entry that will not go keeps the run's root and its .lease", () => {
  const stuck = 'import { test } from "bun:test";\nimport { chmodSync, mkdirSync, writeFileSync } from "node:fs";\n' +
    'test("leaves an entry that cannot go", () => {\n  const ro = `${process.env.TMPDIR}/ro`;\n' +
    '  mkdirSync(ro);\n  writeFileSync(`${ro}/f`, "");\n  chmodSync(ro, 0o500);\n});\n';
  const { scratch, run } = nested({ "stuck.test.ts": stuck });
  expect(run.exitCode).toBe(0);
  const [root] = roots(scratch);
  expect(root).toBeDefined();
  try {
    expect(existsSync(join(scratch, root, "ro/f"))).toBe(true);
    expect(lstatSync(join(scratch, root, ".lease")).isFile()).toBe(true);
  } finally {
    chmodSync(join(scratch, root, "ro"), 0o700); // so this run's own teardown can finish
  }
}, 30_000);

// A nested run still testing when the outer run tears down: its root lives under the outer
// root (TMPDIR) and holds its own lease, so the outer cleanup must leave it alone.
test("a nested run still alive through the outer teardown keeps its paths", async () => {
  const outer = 'import { test } from "bun:test";\nimport { existsSync } from "node:fs";\n' +
    'test("starts a nested run and does not wait for it", async () => {\n' +
    // Detached (sh exits at once), so this run does not wait for it before its teardown.
    '  Bun.spawnSync(["sh", "-c", \'setsid "$0" test "$1" </dev/null >/dev/null 2>&1 &\', process.execPath, process.env.INNER],\n' +
    '    { cwd: process.env.REPO, env: { ...process.env } }); // TMPDIR is this run\'s root\n' +
    '  for (let i = 0; i < 200 && !existsSync(process.env.STARTED); i++) await Bun.sleep(50);\n}, 15_000);\n';
  const inner = 'import { test } from "bun:test";\nimport { existsSync, writeFileSync } from "node:fs";\n' +
    'test("its paths stay usable", async () => {\n  const root = process.env.TMPDIR;\n' +
    '  writeFileSync(process.env.STARTED, root);\n  await Bun.sleep(3000);\n' +
    '  const ok = existsSync(`${root}/.lease`) && existsSync(process.env.TODAY_DAEMON_BIN);\n' +
    '  writeFileSync(process.env.RESULT, ok ? "ok" : "gone");\n}, 15_000);\n';
  const side = mkdtempSync(join(process.env.TMPDIR ?? "", "side-"));
  const innerPath = join(side, "inner.test.ts");
  writeFileSync(innerPath, inner);
  const result = join(side, "result");
  const { scratch, run } = nested({ "outer.test.ts": outer },
    { INNER: innerPath, STARTED: join(side, "started"), RESULT: result });
  expect(run.exitCode).toBe(0); // the outer run and its teardown are over
  expect(await until(() => existsSync(result), 15_000)).toBe(true);
  expect(readFileSync(result, "utf8")).toBe("ok");
  const [root] = roots(scratch);
  expect(root).toBeDefined(); // kept: a live run's lease was under it
  expect(await until(() => roots(join(scratch, root)).length === 0, 15_000)).toBe(true); // the inner run cleaned up
  expect(lstatSync(join(scratch, root, ".lease")).isFile()).toBe(true); // never left without a lease
}, 45_000);

// Residual, pinned: Bun closes every fd but stdio in a child, so a child does not hold the
// lease. A child that outlives a killed run is covered only by the sweep's 6 h idle rule.
test("a spawned child does not carry the lease", () => {
  const fds = Bun.spawnSync(["sh", "-c", "ls -l /proc/$$/fd"]).stdout.toString();
  expect(fds).toContain("->"); // the listing worked
  expect(fds).not.toContain(".lease");
});

// The last rmdir can fail after the .lease is gone (an entry made meanwhile, a parent we
// cannot write). The dir must not stay without a .lease: the sweep never touches one.
test("a root whose last rmdir fails (parent not writable) gets its .lease back", () => {
  const lock = 'import { test } from "bun:test";\nimport { chmodSync } from "node:fs";\nimport { dirname } from "node:path";\n' +
    'test("makes the root\'s parent read-only", () => chmodSync(dirname(process.env.TMPDIR), 0o500));\n';
  const { scratch, run, stderr } = nested({ "lock.test.ts": lock });
  try {
    expect(run.exitCode).toBe(0);
    const [root] = roots(scratch);
    expect(root).toBeDefined();
    expect(lstatSync(join(scratch, root, ".lease")).isFile()).toBe(true);
    expect(stderr).toContain("its .lease was made again");
  } finally {
    chmodSync(scratch, 0o700);
  }
}, 30_000);

/** A fixture that starts a detached writer filling `dir` with files until it is killed. */
function writer(dir: string, pidFile: string): string {
  return 'import { test } from "bun:test";\nimport { mkdirSync, writeFileSync } from "node:fs";\n' +
    `test("starts a writer", async () => {\n  const dir = ${dir};\n  mkdirSync(dir, { recursive: true });\n` +
    '  Bun.spawnSync(["sh", "-c", \'i=0; while :; do i=$((i+1)); : > "$1/w$i" 2>/dev/null || exit 0; done </dev/null >/dev/null 2>&1 & echo $! > "$2"\', "sh", dir, ' +
    `${JSON.stringify(pidFile)}]);\n  await Bun.sleep(100);\n});\n`;
}

function stopWriter(pidFile: string) {
  try {
    process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  } catch {}
}

test("a root whose last rmdir fails (ENOTEMPTY) gets its .lease back", () => {
  const side = mkdtempSync(join(process.env.TMPDIR ?? "", "side-"));
  const pid = join(side, "writer.pid");
  try {
    const { scratch, run, stderr } = nested({ "w.test.ts": writer("process.env.TMPDIR", pid) });
    expect(run.exitCode).toBe(0);
    const [root] = roots(scratch);
    expect(root).toBeDefined();
    expect(lstatSync(join(scratch, root, ".lease")).isFile()).toBe(true);
    expect(stderr).toContain("ENOTEMPTY on the last rmdir");
  } finally {
    stopWriter(pid);
  }
}, 30_000);

test("a dead nested root whose last rmdir fails (ENOTEMPTY) gets its .lease back", () => {
  const side = mkdtempSync(join(process.env.TMPDIR ?? "", "side-"));
  const pid = join(side, "writer.pid");
  const dead = 'import { test } from "bun:test";\nimport { mkdirSync, writeFileSync } from "node:fs";\n' +
    'test("leaves a dead nested run\'s root", () => {\n  mkdirSync(`${process.env.TMPDIR}/proxy-tests-dead01`);\n' +
    '  writeFileSync(`${process.env.TMPDIR}/proxy-tests-dead01/.lease`, "");\n});\n';
  try {
    const { scratch, run } = nested({
      "a.test.ts": dead,
      "b.test.ts": writer("`${process.env.TMPDIR}/proxy-tests-dead01`", pid),
    });
    expect(run.exitCode).toBe(0);
    const [root] = roots(scratch);
    expect(root).toBeDefined();
    expect(lstatSync(join(scratch, root, "proxy-tests-dead01/.lease")).isFile()).toBe(true);
    expect(lstatSync(join(scratch, root, ".lease")).isFile()).toBe(true);
  } finally {
    stopWriter(pid);
  }
}, 30_000);
