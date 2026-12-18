import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLimitError, isLimited, listAccounts, markAuthFailed, markLimited, observeRateLimit, resetAccountState } from "../src/accounts";
import { claudeClassifier, needsSecondOpinion } from "../src/hygiene-proof";

// Nov 3, 13:31: the first account in order answered "You've hit your weekly limit" (is_error),
// wasn't marked limited, and every photo got "couldn't check the photo (classifier error)".
const saved = { ...process.env };
let root = "";
const spawn = Bun.spawn;

function setup(names: string[]) {
  root = mkdtempSync(join(tmpdir(), "classifier-retry-"));
  process.env.PROXY_STATE_DIR = join(root, "state");
  process.env.CLAUDE_CONFIG_DIR = join(root, "base");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  for (const name of names) {
    const dir = join(root, "state/accounts", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "oauth-token"), `fake-token-${name}`, { mode: 0o600 });
  }
  process.env.CLAUDE_ACCOUNT_ORDER = names.join(",");
  resetAccountState();
}

/**
 * Each launch prints the next scripted stream-json lines and records the account's token. A
 * string reply is the child's own code instead.
 */
function script(replies: (unknown[] | string)[], models: string[] = []) {
  const tokens: string[] = [];
  (Bun as any).spawn = (args: string[], options: any) => {
    tokens.push(options.env.CLAUDE_CODE_OAUTH_TOKEN);
    models.push(args[args.indexOf("--model") + 1]);
    const reply = replies.shift() ?? [];
    const code =
      typeof reply === "string"
        ? reply
        : `process.stdin.resume();process.stdin.on("end",()=>{console.log(${JSON.stringify(reply.map((l) => JSON.stringify(l)).join("\n"))})})`;
    return spawn([process.execPath, "-e", code], {
      ...options,
      env: { PATH: process.env.PATH },
    });
  };
  return tokens;
}

afterEach(() => {
  Bun.spawn = spawn;
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  resetAccountState();
  if (root) rmSync(root, { recursive: true, force: true });
});

const image = { mediaType: "image/jpeg", bytes: Buffer.from("creatine tub") };
const limited = [{ type: "result", is_error: true, result: "You've hit your weekly limit · resets Nov 8, 4am" }];
const verdict = [
  { type: "result", is_error: false, structured_output: { kind: "creatine", confidence: 0.9, reason: "tub", reading: "" } },
];

test("the limit texts Claude Code prints, with or without the window, are limit errors", () => {
  for (const text of [
    "You have hit your limit",
    "You've hit your weekly limit · resets Nov 8, 4am",
    "You've hit your session limit",
    "You've hit your usage credit limit",
    "You've hit your monthly spend limit",
  ])
    expect(isLimitError(undefined, text)).toBe(true);
  expect(isLimitError(undefined, "API Error: 529 overloaded")).toBe(false);
  expect(isLimitError(undefined, "You've hit your fast limit")).toBe(false);
});

test("a limited account is marked and the next account classifies the photo", async () => {
  setup(["first", "second"]);
  const tokens = script([limited, verdict]);
  const v = await claudeClassifier(image, { kinds: ["creatine"] });
  expect(v.kind).toBe("creatine");
  expect(tokens).toEqual(["fake-token-first", "fake-token-second"]);
  expect(isLimited(listAccounts().find((a) => a.name === "first")!)).toBe(true);
  // The next photo goes straight to the account that works.
  const next = script([verdict]);
  expect((await claudeClassifier(image, { kinds: ["creatine"] })).kind).toBe("creatine");
  expect(next).toEqual(["fake-token-second"]);
});

test("an error that isn't a limit tries the next account without marking the first", async () => {
  setup(["first", "second"]);
  const tokens = script([[{ type: "result", is_error: true, result: "API Error: 529 overloaded" }], verdict]);
  expect((await claudeClassifier(image, { kinds: ["creatine"] })).kind).toBe("creatine");
  expect(tokens).toEqual(["fake-token-first", "fake-token-second"]);
  expect(isLimited(listAccounts().find((a) => a.name === "first")!)).toBe(false);
});

test("when every account fails, the error names the last reason", async () => {
  setup(["first", "second", "third", "fourth"]);
  const tokens = script([limited, [{ type: "system" }], [{ type: "result", is_error: true, result: "API Error: 500" }], verdict]);
  await expect(claudeClassifier(image, { kinds: ["creatine"] })).rejects.toThrow("API Error: 500");
  // Three tries at most, a fourth account is left alone.
  expect(tokens).toEqual(["fake-token-first", "fake-token-second", "fake-token-third"]);
});

test("a 429 status or a limit in errors[] marks the account; a rejected rate_limit_event too", async () => {
  setup(["first", "second", "third"]);
  script([
    [{ type: "result", is_error: true, api_error_status: 429, result: "Too many requests" }],
    [{ type: "result", is_error: true, result: "", errors: ["You've hit your weekly limit"] }],
    verdict,
  ]);
  expect((await claudeClassifier(image, { kinds: ["creatine"] })).kind).toBe("creatine");
  const limitedNow = (name: string) => isLimited(listAccounts().find((a) => a.name === name)!);
  expect([limitedNow("first"), limitedNow("second"), limitedNow("third")]).toEqual([true, true, false]);

  setup(["first", "second"]);
  const reset = Math.floor(Date.now() / 1000) + 3600;
  // The result itself isn't a limit text: only the event can mark the account.
  script([
    [
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: reset } },
      { type: "result", is_error: true, result: "API Error: 500" },
    ],
    verdict,
  ]);
  await claudeClassifier(image, { kinds: ["creatine"] });
  expect(limitedNow("first")).toBe(true);
});

test("a try that times out moves to the next account", async () => {
  setup(["first", "second"]);
  process.env.HYGIENE_CLASSIFIER_TIMEOUT_MS = "300";
  const tokens = script([`process.stdin.resume();setInterval(()=>{},1000)`, verdict]);
  expect((await claudeClassifier(image, { kinds: ["creatine"] })).kind).toBe("creatine");
  expect(tokens).toEqual(["fake-token-first", "fake-token-second"]);
});

const NL = String.fromCharCode(10);

/**
 * A fake CLI process, so no launch or kill depends on how busy the machine is. Every launch
 * and kill goes into `events` in order. A wedged child ignores SIGTERM and ends only on
 * SIGKILL; an answering child prints `lines` and exits 0 once its input ends.
 */
function fakeChild(events: string[], name: string, lines: unknown[] | 'wedged') {
  let finish = () => {};
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => (exit = resolve));
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        if (lines !== 'wedged') controller.enqueue(new TextEncoder().encode(lines.map((line) => JSON.stringify(line)).join(NL) + NL));
        controller.close();
      };
    },
  });
  const child = {
    pid: 0,
    signalCode: null as string | null,
    exitCode: null as number | null,
    exited,
    stdout,
    stderr: new ReadableStream({ start: (controller) => controller.close() }),
    stdin: {
      write: (chunk: string) => chunk.length,
      flush: () => {},
      // The answering child replies once its input is complete, as the CLI does.
      end: () => {
        if (lines === 'wedged') return;
        finish();
        child.exitCode = 0;
        exit(0);
      },
    },
    kill(signal: string | number = 'SIGTERM') {
      events.push(`${name}: ${signal}`);
      if (lines === 'wedged' && signal !== 'SIGKILL' && signal !== 9) return; // it ignores SIGTERM
      if (child.signalCode !== null || child.exitCode !== null) return;
      child.signalCode = String(signal);
      finish();
      exit(137);
    },
  };
  return child;
}

test('a child that ignores SIGTERM gets SIGKILL after the grace, then the next account answers', async () => {
  setup(['only']);
  process.env.HYGIENE_CLASSIFIER_TIMEOUT_MS = '300';
  // No real processes and no wall clock: under load a bun start alone took seconds (Dec 4,
  // Forge at load 15: 5.65 s end to end). The first child is wedged, the next one answers.
  const events: string[] = [];
  const children: ReturnType<typeof fakeChild>[] = [];
  const tokens: (string | undefined)[] = [];
  (Bun as any).spawn = (_args: string[], options: any) => {
    tokens.push(options.env.CLAUDE_CODE_OAUTH_TOKEN);
    const name = `child ${children.length + 1}`;
    events.push(`${name}: spawned`);
    const child = fakeChild(events, name, children.length === 0 ? 'wedged' : verdict);
    children.push(child);
    return child;
  };
  // The classifier's timers, recorded with the delays it asks for and fired by hand in order.
  type Timer = { id: number; delay: number; run: () => void; state: 'pending' | 'fired' | 'cleared' };
  const timers: Timer[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  (globalThis as any).setTimeout = (run: () => void, delay = 0) => {
    timers.push({ id: timers.length + 1, delay, run, state: 'pending' });
    return timers.length;
  };
  (globalThis as any).clearTimeout = (id: unknown) => {
    const timer = timers.find((t) => t.id === id);
    if (timer?.state === 'pending') timer.state = 'cleared';
  };
  const pending = () => timers.filter((t) => t.state === 'pending');
  /** Lets the classifier's promise chain run until `done`, counting turns, not time. */
  const settle = async (done: () => boolean) => {
    for (let turn = 0; turn < 2_000 && !done(); turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  const fire = (delay: number) => {
    expect(pending().map((t) => t.delay)).toEqual([delay]);
    const [timer] = pending();
    timer.state = 'fired';
    timer.run();
  };
  try {
    let answer: Awaited<ReturnType<typeof claudeClassifier>> | undefined;
    let failure: unknown;
    claudeClassifier(image, { kinds: ['creatine'] }).then((v) => (answer = v), (e) => (failure = e));

    await settle(() => pending().length > 0);
    expect(events).toEqual(['child 1: spawned']);
    // The 0.3 s timeout: SIGTERM, which the wedged child ignores.
    fire(300);
    await settle(() => pending().length > 0);
    expect(events).toEqual(['child 1: spawned', 'child 1: SIGTERM']);
    // The 2 s grace: SIGKILL, give up, and only then the next account.
    fire(2_000);
    await settle(() => answer !== undefined || failure !== undefined);
    expect(failure).toBeUndefined();
    expect(answer?.kind).toBe('creatine');
    expect(events).toEqual(['child 1: spawned', 'child 1: SIGTERM', 'child 1: SIGKILL', 'child 2: spawned']);
    expect(children[0].signalCode).toBe('SIGKILL');
    // Every timer asked for: the try's timeout and grace, then the answering try's timeout,
    // cleared when it answered. Nothing is left to fire later.
    expect(timers.map((t) => [t.delay, t.state])).toEqual([[300, 'fired'], [2_000, 'fired'], [300, 'cleared']]);
    expect(tokens[0]).toBe('fake-token-only');
    expect(tokens).toHaveLength(2);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
  // Only a watchdog for a hung run: nothing above waits on the wall clock.
}, 30_000);

test("a child that exits before reading its input is a retryable failure", async () => {
  setup(["first", "second"]);
  // A large image so the write can't all fit in the pipe before the child is gone.
  const big = { mediaType: "image/jpeg", bytes: Buffer.alloc(4 * 1024 * 1024, 7) };
  const tokens = script([`process.exit(1)`, verdict]);
  expect((await claudeClassifier(big, { kinds: ["creatine"] })).kind).toBe("creatine");
  expect(tokens).toEqual(["fake-token-first", "fake-token-second"]);
});

test("a launch that throws fails at once; limited accounts aren't retried", async () => {
  setup(["first", "second"]);
  let launches = 0;
  (Bun as any).spawn = () => {
    launches++;
    throw new Error("boundary stopped");
  };
  await expect(claudeClassifier(image, { kinds: ["creatine"] })).rejects.toThrow("boundary stopped");
  expect(launches).toBe(1);

  // Available accounts first; one already limited is skipped, not tried after the others.
  setup(["first", "second"]);
  markLimited(listAccounts().find((a) => a.name === "first")!);
  const tokens = script([[{ type: "result", is_error: true, result: "API Error: 500" }]]);
  await expect(claudeClassifier(image, { kinds: ["creatine"] })).rejects.toThrow();
  expect(tokens[0]).toBe("fake-token-second");
  expect(tokens).not.toContain("fake-token-first");
});

// Nov 19, slot 2026-11-20/morning-teeth: haiku refused a real teeth photo at 0.6 ("A man holds a
// white cylinder with a flat capped end near his lips, with no visible bristles") and Alex had to
// BYPASS. An unsure refusal now gets a second look from a stronger model.
const result = (kind: string, confidence: number, reason: string) => [
  { type: "result", is_error: false, structured_output: { kind, confidence, reason, reading: "" } },
];
const endOn = result("none", 0.6, "A man holds a white cylinder with a flat capped end near his lips, with no visible bristles.");

test("which verdicts get a second look: only refusals the model wasn't sure of", () => {
  const v = (kind: string, confidence: number) => ({ kind, confidence, reason: "" }) as any;
  expect(needsSecondOpinion(v("none", 0.6), ["teeth"])).toBe(true);
  expect(needsSecondOpinion(v("shower", 0.7), ["teeth"])).toBe(true);
  expect(needsSecondOpinion(v("teeth", 0.5), ["teeth"])).toBe(true);
  // A screenshot or an empty room is refused with certainty: no extra call.
  expect(needsSecondOpinion(v("none", 0.99), ["teeth"])).toBe(false);
  // An accepted photo is never asked again, so a second look can't make the gate stricter.
  expect(needsSecondOpinion(v("teeth", 0.97), ["teeth"])).toBe(false);
  expect(needsSecondOpinion(v("teeth", 0.6), ["teeth"])).toBe(false);
});

test("an unsure refusal of a brush seen end-on is asked again on the stronger model", async () => {
  setup(["first"]);
  const models: string[] = [];
  script([endOn, result("teeth", 0.9, "A toothbrush handle is held at his lips with its head in his mouth.")], models);
  const v = await claudeClassifier(image, { kinds: ["teeth"] });
  expect(v.kind).toBe("teeth");
  expect(v.reason).toContain("(second look)");
  expect(models).toEqual(["haiku", "sonnet"]);
});

test("a confident refusal costs one call; the second look can still refuse; its failure keeps the first verdict", async () => {
  setup(["first"]);
  const once: string[] = [];
  script([result("none", 0.99, "A screenshot of a Safari error page.")], once);
  expect((await claudeClassifier(image, { kinds: ["teeth"] })).kind).toBe("none");
  expect(once).toEqual(["haiku"]);

  const twice: string[] = [];
  script([endOn, result("none", 0.85, "He holds a white vape to his lips.")], twice);
  const refused = await claudeClassifier(image, { kinds: ["teeth"] });
  expect(refused.kind).toBe("none");
  expect(refused.reason).toContain("vape");
  expect(twice).toEqual(["haiku", "sonnet"]);

  // The stronger model erroring: the cheap verdict stands, nothing throws.
  const failing = [{ type: "result", is_error: true, result: "API Error: 500" }];
  script([endOn, failing]);
  const kept = await claudeClassifier(image, { kinds: ["teeth"] });
  expect(kept.kind).toBe("none");
  expect(kept.confidence).toBe(0.6);

  // A weigh-in is never credited on the second look's reading.
  const scale = [{ type: "result", is_error: false, structured_output: { kind: "weight", confidence: 0.8, reason: "scale", reading: "77.24 kg" } }];
  script([result("none", 0.5, "blurry display"), scale]);
  const weighed = await claudeClassifier(image, { kinds: ["weight"] });
  expect(weighed.kind).toBe("none");
  expect(weighed.reading).toBeUndefined();
});

// Dec 12: work hit 100% (429 limited) while default sat at its 80% soft weekly cap with 20% real
// headroom. Because both were isUnavailable(), classifyWith fell back to all.slice(0, 1) — only
// work — deadlocking every photo message even when the gate was cleared.
test("when the lead account is hard-limited, the classifier falls back to a soft-capped account", async () => {
  setup(["work"]);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "oauth-token"), "fake-token-default", { mode: 0o600 });
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
  process.env.CLAUDE_ACCOUNT_WEEKLY_CAP = "default=80";
  const futureReset = Math.floor(Date.now() / 1000) + 86_400;
  const work = listAccounts().find((a) => a.name === "work")!;
  const def = listAccounts().find((a) => a.name === "default")!;
  markLimited(work, Date.now() + 86_400_000);
  observeRateLimit(def, { unifiedWindows: { seven_day: { utilization: 0.8, resetsAt: futureReset } } });

  const tokens = script([verdict]);
  const v = await claudeClassifier(image, { kinds: ["creatine"] });
  expect(v.kind).toBe("creatine");
  expect(tokens).toEqual(["fake-token-default"]);
});

// Review r1 F5 (Dec 17): off, the classifier is offered exactly main's schema; the pantoprazole
// kind is offered only while it is wanted.
test("the schema sent to the classifier names pantoprazole only when it is wanted", async () => {
  setup(["only"]);
  const schemas: string[] = [];
  const reply = [{ type: "result", is_error: false, structured_output: { kind: "teeth", confidence: 0.95, reason: "brushing", reading: "" } }];
  (Bun as any).spawn = (args: string[], options: any) => {
    schemas.push(args[args.indexOf("--json-schema") + 1]);
    const code = `process.stdin.resume();process.stdin.on("end",()=>{console.log(${JSON.stringify(reply.map((l) => JSON.stringify(l)).join("\n"))})})`;
    return spawn([process.execPath, "-e", code], { ...options, env: { PATH: process.env.PATH } });
  };
  await claudeClassifier(image, { kinds: ["teeth", "shower", "creatine"] });
  await claudeClassifier(image, { kinds: ["pantoprazole" as any, "teeth"] });
  expect(schemas[0]).toBe(
    '{"type":"object","properties":{"kind":{"type":"string","enum":["teeth","shower","weight","creatine","walk","penance","none"]},"confidence":{"type":"number"},"reason":{"type":"string"},"reading":{"type":"string"}},"required":["kind","confidence","reason","reading"],"additionalProperties":false}',
  );
  expect(JSON.parse(schemas[1]).properties.kind.enum).toEqual(["pantoprazole", "teeth", "shower", "weight", "creatine", "walk", "penance", "none"]);
});

test("when the only uncapped account hits 429, the same call fails over to a soft-capped account", async () => {
  setup(["work"]);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "oauth-token"), "fake-token-default", { mode: 0o600 });
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
  process.env.CLAUDE_ACCOUNT_WEEKLY_CAP = "default=80";
  const futureReset = Math.floor(Date.now() / 1000) + 86_400;
  const def = listAccounts().find((a) => a.name === "default")!;
  observeRateLimit(def, { unifiedWindows: { seven_day: { utilization: 0.8, resetsAt: futureReset } } });

  const tokens = script([limited, verdict]);
  const v = await claudeClassifier(image, { kinds: ["creatine"] });
  expect(v.kind).toBe("creatine");
  expect(tokens).toEqual(["fake-token-work", "fake-token-default"]);
  expect(isLimited(listAccounts().find((a) => a.name === "work")!)).toBe(true);
});

test("an auth-blocked account is skipped for a soft-capped account; 401 marks auth failed", async () => {
  setup(["work"]);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "oauth-token"), "fake-token-default", { mode: 0o600 });
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
  process.env.CLAUDE_ACCOUNT_WEEKLY_CAP = "default=80";
  const futureReset = Math.floor(Date.now() / 1000) + 86_400;
  const work = listAccounts().find((a) => a.name === "work")!;
  const def = listAccounts().find((a) => a.name === "default")!;
  observeRateLimit(def, { unifiedWindows: { seven_day: { utilization: 0.8, resetsAt: futureReset } } });

  const authErr = [{ type: "result", is_error: true, api_error_status: 401, result: "API Error: 401 invalid authentication credentials" }];
  const firstTokens = script([authErr, verdict]);
  expect((await claudeClassifier(image, { kinds: ["creatine"] })).kind).toBe("creatine");
  expect(firstTokens).toEqual(["fake-token-work", "fake-token-default"]);

  // Next photo skips auth-blocked work and goes straight to soft-capped default.
  const nextTokens = script([verdict]);
  expect((await claudeClassifier(image, { kinds: ["creatine"] })).kind).toBe("creatine");
  expect(nextTokens).toEqual(["fake-token-default"]);

  // Pre-marked auth failure also skips straight to soft-capped default.
  resetAccountState();
  markAuthFailed(work);
  observeRateLimit(def, { unifiedWindows: { seven_day: { utilization: 0.8, resetsAt: futureReset } } });
  const preTokens = script([verdict]);
  expect((await claudeClassifier(image, { kinds: ["creatine"] })).kind).toBe("creatine");
  expect(preTokens).toEqual(["fake-token-default"]);
});

test("when every account is hard-limited, the classifier tries the one resetting soonest", async () => {
  setup(["work"]);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "oauth-token"), "fake-token-default", { mode: 0o600 });
  process.env.CLAUDE_ACCOUNT_ORDER = "work,default";
  const work = listAccounts().find((a) => a.name === "work")!;
  const def = listAccounts().find((a) => a.name === "default")!;
  markLimited(work, Date.now() + 86_400_000);
  markLimited(def, Date.now() + 60_000);

  const tokens = script([verdict]);
  const v = await claudeClassifier(image, { kinds: ["creatine"] });
  expect(v.kind).toBe("creatine");
  expect(tokens).toEqual(["fake-token-default"]);
});
