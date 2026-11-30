// The usage writer thread: appends usage records and syncs usage.sqlite off
// the HTTP thread, one at a time in the order they arrive.
import { writeUsageRecord, type UsageRecord } from "./usage";

declare const self: Worker;

self.onmessage = (event: MessageEvent<{ id: number; directory: string; record: UsageRecord; delayMs: number }>) => {
  const { id, directory, record, delayMs } = event.data;
  try {
    writeUsageRecord(directory, record, delayMs);
  } finally {
    self.postMessage({ id });
  }
};
