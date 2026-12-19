import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => {
  const full = join(ROOT, "deploy/native-engine-key", rel);
  expect(existsSync(full), rel).toBe(true);
  return readFileSync(full, "utf8");
};

describe("deploy/native-engine-key drop-ins", () => {
  test("key drop-ins load only the native key file and never set PROXY_API_KEY", () => {
    for (const rel of [
      "claude-codex-proxy@.service.d/native-engine-key.conf",
      "claude-codex-proxy.service.d/native-engine-key.conf",
      "today-daemon.service.d/native-engine-key.conf",
    ]) {
      const text = read(rel);
      expect(text).toContain("[Service]");
      expect(text).toContain("EnvironmentFile=-%h/.config/native-engine/key.env");
      expect(text).not.toMatch(/^\s*Environment\s*=.*PROXY_API_KEY/m);
      expect(text).not.toMatch(/hygiene-gate\/key\.env/);
    }
  });

  test("the proxy switch and the daemon flag are separate files", () => {
    const sw = read("claude-codex-proxy@.service.d/native-engine.conf");
    expect(sw).toMatch(/^Environment=PROXY_NATIVE_ENGINE=1$/m);
    expect(sw).not.toMatch(/PROXY_API_KEY=/);
    const flag = read("today-daemon.service.d/zz-native-claude.conf");
    const exec = flag.split("\n").filter((line) => line.startsWith("ExecStart="));
    expect(exec[0]).toBe("ExecStart=");
    expect(exec[1]).toContain("--claude-config-dir /home/alex/.local/state/today-claude/profile");
    expect(exec[1]).not.toContain("/.claude ");
  });
});
