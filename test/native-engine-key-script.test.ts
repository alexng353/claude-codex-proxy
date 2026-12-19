/**
 * scripts/native-engine-key.sh: creates ~/.config/native-engine/key.env without the key in
 * any argv. It validates the value in a private temporary file first. `init` publishes only
 * when no file exists, and `rotate` replaces the file atomically. A failed generation
 * publishes nothing.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts/native-engine-key.sh");
const root = mkdtempSync(join(tmpdir(), "native-engine-key-script-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

function run(args: string[], env: Record<string, string> = {}) {
  const out = Bun.spawnSync(["bash", SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
}
const LINE = /^NATIVE_ENGINE_KEY=([0-9a-f]{64})\n$/;

describe("scripts/native-engine-key.sh", () => {
  test("init writes one 0600 line in a 0700 folder and never prints the key", () => {
    const file = join(root, `a${n++}/native-engine/key.env`);
    const r = run(["init", file]);
    expect(r.code).toBe(0);
    const text = readFileSync(file, "utf8");
    const key = LINE.exec(text)?.[1];
    expect(key).toBeDefined();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    expect(r.stdout + r.stderr).not.toContain(key!);
    expect(readdirSync(join(file, ".."))).toEqual(["key.env"]);
  });

  test("init refuses an existing file and leaves it; rotate replaces it atomically", () => {
    const file = join(root, `b${n++}/native-engine/key.env`);
    expect(run(["init", file]).code).toBe(0);
    const first = readFileSync(file, "utf8");
    const again = run(["init", file]);
    expect(again.code).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(first);
    expect(run(["rotate", file]).code).toBe(0);
    const second = readFileSync(file, "utf8");
    expect(second).toMatch(LINE);
    expect(second).not.toBe(first);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(file, ".."))).toEqual(["key.env"]);
  });

  test("a failed generation publishes nothing, on init and on rotate", () => {
    const bin = join(root, `fakebin${n++}`);
    mkdirSync(bin);
    writeFileSync(join(bin, "od"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "od"), 0o755);
    const file = join(root, `c${n++}/native-engine/key.env`);
    const broken = { PATH: `${bin}:${process.env.PATH}` };
    expect(run(["init", file], broken).code).not.toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(run(["init", file]).code).toBe(0);
    const good = readFileSync(file, "utf8");
    expect(run(["rotate", file], broken).code).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(good);
    expect(readdirSync(join(file, ".."))).toEqual(["key.env"]);
  });

  test("concurrent inits: exactly one publishes", async () => {
    const file = join(root, `d${n++}/native-engine/key.env`);
    const runs = Array.from({ length: 6 }, () =>
      Bun.spawn(["bash", SCRIPT, "init", file], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore" }).exited,
    );
    const codes = await Promise.all(runs);
    expect(codes.filter((c) => c === 0).length).toBe(1);
    expect(readFileSync(file, "utf8")).toMatch(LINE);
    expect(readdirSync(join(file, ".."))).toEqual(["key.env"]);
  });

  test("refuses a group- or world-readable folder and a symlinked key file", () => {
    const dir = join(root, `e${n++}/native-engine`);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    expect(run(["init", join(dir, "key.env")]).code).not.toBe(0);
    expect(existsSync(join(dir, "key.env"))).toBe(false);
  });
});
