// Run under `strace -f` by test/wal-header-sync.test.ts. Uses the real
// sessions.ts and its checkpointer worker; marks on stderr let the test tell
// which thread ran each fsync/fdatasync in which phase.
// Usage: bun wal-sync-probe.ts STATE_DIR
process.env.PROXY_STATE_DIR = process.argv[2];
const { checkpointSessionsNow, recordThreadPark } = await import("../../src/sessions");

// console.error goes through write(2), which strace traces (process.stderr.write does not).
const mark = (name: string) => console.error(`MARK-${name}`);
mark(`main-${process.pid}`);
for (let index = 0; index < 5; index++) recordThreadPark(`thread-${index}`, `session-${index}`);
for (let cycle = 0; cycle < 2; cycle++) {
  mark(`checkpoint-${cycle}`);
  const result = await checkpointSessionsNow();
  console.error(`RESULT ${JSON.stringify(result)}`);
  // The session writes a turn makes on the HTTP thread after a checkpoint.
  mark(`write-${cycle}`);
  recordThreadPark("after", `session-a${cycle}`);
  recordThreadPark("after", `session-b${cycle}`);
  mark(`written-${cycle}`);
}
mark("end");
process.exit(0);

// A module, for top-level await.
export {};
