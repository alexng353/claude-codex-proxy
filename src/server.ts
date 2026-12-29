#!/usr/bin/env bun
import { askInstructions } from "./hygiene-ask";
import { startWeightWorker } from "./weight-worker";
import { sendTodayNotice, startAuthWarnings } from "./auth-health";
import { startOrderNotices } from "./account-order";
import { handleRequest } from "./app";
import { drainBlockedTasks } from "./blocked-tasks";
import { startCodexCapHeartbeat } from "./codex-cap";
import { remoteGate, startPhotoRetries } from "./hygiene-remote";
import { startGymPolling, startPhoneWakes, startWakeRetries } from "./hygiene-gate";
import { pinsToken } from "./pins";
import { closeIdleWorkers } from "./claude";
import { healthInfo, isDraining, runningCommit, setDraining } from "./handoff";
import { drainPerpetual, perpetualBusy } from "./perpetual";
import { startUsageProbe } from "./usage-probe";
import { drainUsage } from "./usage";
import { flushWorkerEvents } from "./worker-events";
import { startKeepwarm } from "./keepwarm";
import { startZoneCheck } from "./zone-check";

// Refuse startup on changed/unapproved ruling bytes, even while intake is disabled.
askInstructions();

// A handoff must never drain the working slot in favor of a broken Claude pin.
const claudeBin = process.env.CLAUDE_BIN ?? "claude";
if (!Bun.which(claudeBin)) {
  console.error(`CLAUDE_BIN is missing or not executable: ${JSON.stringify(claudeBin)}`);
  process.exit(1);
}

const hostname = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3456);
/** This copy's own port for /health, so a handoff checks the new copy itself (alex-0230). */
const healthPort = Number(process.env.HEALTH_PORT ?? 0);
/** After this long a draining copy logs what still runs; it keeps waiting (F9). */
const DRAIN_WARN_MS = Number(process.env.DRAIN_WARN_MS ?? 2 * 60 * 60_000);

if (!["127.0.0.1", "localhost", "::1"].includes(hostname) && !process.env.PROXY_API_KEY) {
  throw new Error("PROXY_API_KEY is required when binding outside localhost");
}

// The pin API's write token (src/pins.ts), made now so local tools can read it before any pin call.
try {
  pinsToken();
} catch (cause) {
  console.error("Pins: unable to create the pin token:", (cause as Error).message);
}

// reusePort: during a handoff the next copy listens on the same port beside this one
// (alex-0230), so nothing is refused while one starts and the other drains.
const server = Bun.serve({
  hostname,
  port,
  reusePort: true,
  fetch: (request, self) => handleRequest(request, self.requestIP(request)?.address),
});
console.log(`Claude Codex Proxy ${runningCommit()} listening at ${server.url}`);
const own = healthPort
  ? Bun.serve({
      hostname: "127.0.0.1",
      port: healthPort,
      fetch: () => Response.json(healthInfo(server.pendingRequests)),
    })
  : undefined;
// Idle accounts have no turn headers; /usage fills their meters for routing and caps.
const stopProbe = startUsageProbe();
const stopWarnings = startAuthWarnings();
// One notice to Bubble per account order flip (account-order.ts).
const stopOrderNotices = startOrderNotices(sendTodayNotice);
const stopPhotoRetries = startPhotoRetries(remoteGate() ?? `http://127.0.0.1:${port}`);
const stopWakeRetries = startWakeRetries();
// Reads gym sessions from Uplifting while there are plans (gym-sync.ts).
const stopGym = startGymPolling();
// Wakes Cairn on the phone when the gate locks or clears, for the Screen Time shield (phone-wake.ts).
const stopPhoneWakes = startPhoneWakes();
const stopWeights = startWeightWorker();
// Runtime Intl vs the system zone database for Vancouver: logs, pages once (zone-check.ts).
const stopZoneCheck = startZoneCheck();
// Codex weekly %, agent Codex spawns and their refusals, one line per 10 min (codex-cap.ts).
const stopCodexCapHeartbeat = startCodexCapHeartbeat();
// Keeps Bubble's prompt cache and parked worker warm through idle gaps (keepwarm.ts).
const stopKeepwarm = startKeepwarm();

/**
 * Hand over (alex-0230): stop accepting, start no new work (the usage probe, idle
 * Claude workers, memory summaries), let every open request, summary and probe
 * finish, then exit 0 so the unit stays down. Nothing open is ever cut: a turn that
 * runs for hours keeps this copy alive for hours (logged every DRAIN_WARN_MS).
 */
async function drain(signal: string): Promise<void> {
  if (isDraining()) return;
  setDraining(true);
  console.log(`Draining on ${signal}: ${server.pendingRequests} open requests`);
  let probeDone = false;
  void stopProbe().finally(() => (probeDone = true));
  const warningsDone = stopWarnings();
  const orderNoticesDone = stopOrderNotices();
  const photosDone = stopPhotoRetries();
  const wakesDone = stopWakeRetries();
  const gymDone = stopGym();
  const phoneWakesDone = stopPhoneWakes();
  stopZoneCheck();
  stopCodexCapHeartbeat();
  // Before closing idle workers: drops the hold on Bubble's and kills a running ping.
  stopKeepwarm();
  let weightsDone = false;
  void stopWeights().finally(() => (weightsDone = true));
  closeIdleWorkers();
  let memoryDone = false;
  void drainPerpetual().finally(() => (memoryDone = true));
  server.stop(false);
  let warnAt = Date.now() + DRAIN_WARN_MS;
  while (server.pendingRequests > 0 || perpetualBusy() > 0 || !memoryDone || !probeDone || !weightsDone) {
    await Bun.sleep(1000);
    closeIdleWorkers();
    if (Date.now() >= warnAt) {
      console.log(
        `Still draining: ${server.pendingRequests} requests, ${perpetualBusy()} memory, probe ${probeDone ? "done" : "running"}`,
      );
      warnAt = Date.now() + DRAIN_WARN_MS;
    }
  }
  closeIdleWorkers();
  await warningsDone;
  await orderNoticesDone;
  await photosDone;
  await wakesDone;
  await gymDone;
  await phoneWakesDone;
  // Requests are done, so no new recording starts; finish the ones (and pages) in flight.
  await drainBlockedTasks();
  // Usage records are written on their own thread. Never exit with one
  // unwritten: past 30 s the rest are written inline.
  await drainUsage(30_000);
  // Worker launch/close lines are queued too (worker-events.ts); bounded like usage.
  await flushWorkerEvents(10_000);
  console.log("Drained: every request finished");
  own?.stop(true);
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void drain(signal));
