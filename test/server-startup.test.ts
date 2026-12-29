import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a missing CLAUDE_BIN refuses startup before the slot can advertise health", async () => {
  const home = mkdtempSync(join(tmpdir(), "proxy-startup-"));
  const missing = join(home, "missing-claude");
  try {
    const child = Bun.spawn([process.execPath, "src/server.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: { HOME: home, PROXY_STATE_DIR: home, PORT: "0", HEALTH_PORT: "0", CLAUDE_BIN: missing },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 3000,
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(stdout).not.toContain("listening at");
    expect(exit).toBe(1);
    expect(stderr).toContain("CLAUDE_BIN");
    expect(stderr).toContain(missing);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
