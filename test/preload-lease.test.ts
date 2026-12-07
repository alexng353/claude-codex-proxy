import { expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
