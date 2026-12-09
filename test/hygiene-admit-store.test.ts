/**
 * dhg3 M4 (M3 r2 R2-M2): the admit image store's bound holds across proxy copies. Scan, bound
 * check and write run under the store's own lock (two copies serve during a handoff); a scan
 * that can't read the store whole refuses (an unknown total is never spare room); a file
 * another copy pruned between the listing and its stat is skipped, the rest still counted.
 * The second copy is test/fixtures/hygiene-peer.ts `image`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { admitImage, imageDir, setImageStoreLimitsForTests, setImageStoreTestHooks } from "../src/hygiene-admit";
import { resetGateCache } from "../src/hygiene-gate";

const KEY = "admit-store-test-key";
const PEER = join(import.meta.dir, "fixtures", "hygiene-peer.ts");
const ENV = ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "PROXY_API_KEY", "PROXY_NATIVE_ENGINE", "HYGIENE_GATE_REMOTE", "HYGIENE_GATE_MACHINE"];
const saved: Record<string, string | undefined> = {};
let root = "";
let run = 0;
const children: Array<ReturnType<typeof Bun.spawn>> = [];

const bytesOf = (name: string) => Buffer.from(`\xff\xd8\xff${name}`, "latin1");
const shaOf = (name: string) => createHash("sha256").update(bytesOf(name)).digest("hex");
const store = (name: string) => admitImage(shaOf(name), bytesOf(name));
const images = () => readdirSync(imageDir()).filter((n) => /^[0-9a-f]{64}$/.test(n));
const upload = async (name: string) => {
  const response = await handleRequest(
    new Request(`http://localhost:3456/native/v1/admit/image/${shaOf(name)}`, { method: "PUT", body: bytesOf(name), headers: { "content-type": "application/octet-stream", authorization: `Bearer ${KEY}` } }),
    "127.0.0.1",
  );
  return { status: response.status, body: await response.json() };
};
async function until(what: () => boolean, ms: number, label: string): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}
/** A second proxy copy storing `name`; it stops after its scan and bound check, before its write, for `holdMs`. */
function peerImage(name: string, limits: { count: number; bytes: number }, holdMs = 400) {
  const ready = join(process.env.PROXY_STATE_DIR!, `peer-${name}.ready`);
  const child = Bun.spawn([process.execPath, PEER, "image"], {
    env: { ...process.env, PEER_CLOCK_MS: String(Date.now()), PEER_READY: ready, PEER_IMAGE: name, PEER_LIMITS: `${limits.count},${limits.bytes}`, PEER_HOLD_MS: String(holdMs) },
    stdout: "ignore",
    stderr: "ignore",
  });
  children.push(child);
  return {
    scanned: () => until(() => existsSync(ready), 15_000, `peer ${name} scanned`),
    done: async () => {
      await until(() => existsSync(`${ready}.done`), 15_000, `peer ${name} done`);
      return JSON.parse(readFileSync(`${ready}.done`, "utf8"));
    },
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hygiene-admit-store-"));
  for (const key of ENV) saved[key] = process.env[key];
  process.env.PROXY_API_KEY = KEY;
  process.env.PROXY_NATIVE_ENGINE = "1";
  process.env.HYGIENE_GATE_MACHINE = "forge";
  delete process.env.HYGIENE_GATE_REMOTE;
});
afterAll(() => {
  for (const child of children) child.kill(9);
  resetGateCache();
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  run++;
  const dir = join(root, `case-${run}`);
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  resetGateCache();
});
afterEach(() => {
  setImageStoreLimitsForTests(null);
  setImageStoreTestHooks({});
});

test("two copies near the count bound: one image left, two uploads at once, the store never exceeds the bound", async () => {
  const limits = { count: 2, bytes: 1 << 20 };
  setImageStoreLimitsForTests(limits);
  expect(store("n0")).toEqual({ ok: true });
  const peer = peerImage("p1", limits);
  await peer.scanned();
  let ours: unknown;
  try {
    ours = store("o1");
  } catch (error) {
    ours = { threw: (error as Error).message };
  }
  const theirs = await peer.done();
  expect(images().length).toBeLessThanOrEqual(limits.count);
  // The peer passed its check first; ours waited for its write and is refused (full, or busy past the wait).
  expect(theirs).toEqual({ ok: true });
  expect(ours).not.toEqual({ ok: true });
  expect(existsSync(join(imageDir(), shaOf("o1")))).toBe(false);
});

test("two copies near the byte bound: room for one more image, two uploads at once, the bytes never exceed the bound", async () => {
  const size = bytesOf("b0").length;
  const limits = { count: 100, bytes: size * 2 + Math.floor(size / 2) };
  setImageStoreLimitsForTests(limits);
  expect(store("b0")).toEqual({ ok: true });
  const peer = peerImage("b1", limits);
  await peer.scanned();
  let ours: unknown;
  try {
    ours = store("b2");
  } catch (error) {
    ours = { threw: (error as Error).message };
  }
  expect(await peer.done()).toEqual({ ok: true });
  const total = images().reduce((sum, name) => sum + readFileSync(join(imageDir(), name)).length, 0);
  expect(total).toBeLessThanOrEqual(limits.bytes);
  expect(ours).not.toEqual({ ok: true });
});

test("a scan that can't read the store whole refuses: 503 'Image store unavailable', nothing written", async () => {
  setImageStoreLimitsForTests({ count: 2, bytes: 1 << 20 });
  expect(store("s0")).toEqual({ ok: true });
  expect(store("s1")).toEqual({ ok: true });
  // An entry stat can't read (ELOOP): not a file another copy pruned, so the total is unknown.
  symlinkSync("loop", join(imageDir(), "loop"));
  expect(await upload("s2")).toEqual({ status: 503, body: { error: "Image store unavailable" } });
  expect(existsSync(join(imageDir(), shaOf("s2")))).toBe(false);
});

test("a file another copy pruned between the listing and its stat is skipped; the rest still count (no fail-open)", async () => {
  setImageStoreLimitsForTests({ count: 2, bytes: 1 << 20 });
  expect(store("c0")).toEqual({ ok: true });
  expect(store("c1")).toEqual({ ok: true });
  // Listed first, gone before its stat: ENOENT on the first entry.
  setImageStoreTestHooks({ listed: (names) => void names.unshift("f".repeat(64)) });
  expect(await upload("c2")).toEqual({ status: 503, body: { error: "Image store full" } });
  expect(existsSync(join(imageDir(), shaOf("c2")))).toBe(false);
  // Positive control: with room, the same vanished entry does not stop a write.
  setImageStoreLimitsForTests({ count: 3, bytes: 1 << 20 });
  expect(await upload("c3")).toEqual({ status: 200, body: { ok: true } });
});

test("an expired image another copy already pruned is skipped, and expiry still makes room", async () => {
  setImageStoreLimitsForTests({ count: 2, bytes: 1 << 20 });
  expect(store("e0")).toEqual({ ok: true });
  expect(store("e1")).toEqual({ ok: true });
  const old = new Date(Date.now() - 8 * 86_400_000);
  utimesSync(join(imageDir(), shaOf("e0")), old, old);
  setImageStoreTestHooks({ listed: (names) => void names.unshift("e".repeat(64)) });
  expect(await upload("e2")).toEqual({ status: 200, body: { ok: true } });
  expect(images().sort()).toEqual([shaOf("e1"), shaOf("e2")].sort());
});

test("control: writes nothing into the image folder but images (the store lock lives beside it)", () => {
  expect(store("l0")).toEqual({ ok: true });
  expect(readdirSync(imageDir())).toEqual([shaOf("l0")]);
});

// M4 Part A r2 (Noether M1): a copy never waits for the store lock on its serving thread (design-r5 P-19).
test("while a peer holds the store, an upload here is refused at once (503 unavailable), not after a blocking wait", async () => {
  const limits = { count: 100, bytes: 1 << 20 };
  setImageStoreLimitsForTests(limits);
  const peer = peerImage("w1", limits, 1_500);
  await peer.scanned();
  const started = performance.now();
  const answer = await upload("w2");
  const blocked = performance.now() - started;
  expect(answer).toEqual({ status: 503, body: { error: "Image store unavailable" } });
  // The peer holds the lock ~1.5 s: a sync wait would block this thread for most of that.
  expect(blocked).toBeLessThan(500);
  expect(await peer.done()).toEqual({ ok: true });
  // Positive control: once the peer let go, the same upload is stored.
  expect(await upload("w2")).toEqual({ status: 200, body: { ok: true } });
});

// M4 Part A r2 (Noether M2): a resend never acknowledges an unreadable store, nor renews it.
test("a resend of a stored image on an unreadable store is 503 and its 7 days are not renewed", async () => {
  expect(store("r0")).toEqual({ ok: true });
  const path = join(imageDir(), shaOf("r0"));
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(path, old, old);
  symlinkSync("loop", join(imageDir(), "loop"));
  expect(await upload("r0")).toEqual({ status: 503, body: { error: "Image store unavailable" } });
  expect(await upload("r1")).toEqual({ status: 503, body: { error: "Image store unavailable" } });
  expect(Math.abs(statSync(path).mtimeMs - old.getTime())).toBeLessThan(1_000);
});

test("control: a resend on a healthy, full store is 200 and renews its 7 days", async () => {
  setImageStoreLimitsForTests({ count: 1, bytes: 1 << 20 });
  expect(store("h0")).toEqual({ ok: true });
  const path = join(imageDir(), shaOf("h0"));
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(path, old, old);
  expect(await upload("h0")).toEqual({ status: 200, body: { ok: true } });
  expect(statSync(path).mtimeMs).toBeGreaterThan(old.getTime() + 3_600_000);
  expect(await upload("h1")).toEqual({ status: 503, body: { error: "Image store full" } });
});
