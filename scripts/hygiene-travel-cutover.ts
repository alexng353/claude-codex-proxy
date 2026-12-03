#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tryLock, unlock } from "../src/filelock";
import { cutoverTravelState } from "../src/hygiene-travel-cutover";

const [mode, statePath, backupPath] = process.argv.slice(2);
if ((mode !== "activate" && mode !== "rollback" && mode !== "fence") || (mode !== "fence" && (!statePath || !backupPath)))
  throw Error("usage: bun scripts/hygiene-travel-cutover.ts fence | activate|rollback STATE BACKUP (run fence on every follower first)");
const handoff = join(homedir(), ".local/state/proxy-handoff");
mkdirSync(handoff, { recursive: true });
writeFileSync(join(handoff, "hold-proxy"), "hygiene travel cutover: release only after verified deployment\n", { mode: 0o600 });
function systemctl(...args: string[]) {
  const r = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode) throw Error(`systemctl ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
systemctl("stop", "proxy-handoff.timer");
const handoffLock = join(handoff, "lock");
if (!tryLock(handoffLock, false).held) throw Error("handoff is running; leave hold/timer stopped and retry after it exits");
try {
  const quiesce = async () => {
    const units = ["claude-codex-proxy.service", "claude-codex-proxy@a.service", "claude-codex-proxy@b.service"];
    for (const unit of units) {
      const pid = Number(systemctl("show", unit, "--property=MainPID", "--value"));
      if (pid) systemctl("kill", "--kill-whom=main", "--signal=SIGTERM", unit);
    }
    // Normal graceful drain: never force-kill an open model turn. All internal gate timers
    // and queued gate work disappear with the main process, not merely with its listener.
    for (;;) {
      let running = false;
      for (const unit of units) {
        const fields = systemctl("show", unit, "--property=MainPID,ControlPID,ActiveState");
        if (!/^MainPID=0$/m.test(fields) || !/^ControlPID=0$/m.test(fields) || !/^ActiveState=(inactive|failed)$/m.test(fields)) running = true;
      }
      if (!running) break;
      await Bun.sleep(1000);
    }
    // Refuse an unmanaged copy too; do not guess that it uses a different state file.
    for (const pid of readdirSync("/proc").filter(p => /^\d+$/.test(p))) {
      let argv: string[];
      try { argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { continue; }
      if (argv.some(a => /(?:^|\/)src\/server\.ts$/.test(a))) throw Error(`server process ${pid} still exists; fence incomplete`);
    }
    if (!existsSync(join(handoff, "hold-proxy"))) throw Error("handoff hold disappeared; fence incomplete");
    console.log("FENCED: proxy units inactive, MainPID/ControlPID zero, no server.ts process; handoff timer stopped and hold retained");
  };
  if (mode === "fence") await quiesce();
  else await cutoverTravelState({ mode, statePath, backupPath, quiesce });
  // activate prepares the locked backup only. Start B after every machine printed FENCED.
  // rollback restores compatible current state; start the previous slot only after success.
  console.log(`${mode} complete; proxy and handoff remain stopped for the build lane`);
} finally { unlock(handoffLock); }
