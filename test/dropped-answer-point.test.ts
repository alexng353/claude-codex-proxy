import { expect, test } from "bun:test";
import { forkPoint } from "../src/dropped-answer";

/** A checkpoint "x" holds the result of its call entry "call-x". */
const cp = (uuid: string, toolUseId: string, text: string) => ({ uuid, toolUseId, text, callUuid: `call-${uuid}` });
const one = cp("a", "t1", "one"), two = cp("b", "t2", "two"), dropped = cp("c", "t3", "three");
/** Every checkpoint's chain runs through its own call entry to the explicit root "r". */
const intact = new Map<string, string | null | undefined>([
  ["r", null],
  ...["a", "b", "b2", "c", "r2"].flatMap((id) => [[id, `call-${id}`], [`call-${id}`, "r"]] as Array<[string, string]>),
]);

test("forkPoint: the kept id's checkpoint", () => {
  expect(forkPoint([one, two, dropped], "t2", "two", intact)).toEqual({ checkpoint: "b" });
  // Empty text is fine: the id is the identity.
  expect(forkPoint([cp("a", "t1", ""), cp("b", "t2", ""), dropped], "t2", "", intact)).toEqual({ checkpoint: "b" });
  // A rejected attempt with the same text never wins.
  expect(forkPoint([one, cp("r2", "tr", "two"), two, dropped], "t2", "two", intact)).toEqual({ checkpoint: "b" });
});

test("forkPoint: each check falls back on its own", () => {
  expect(forkPoint([one, two, dropped], undefined, "two", intact)).toEqual({ reason: "no-answer-id" });
  expect(forkPoint([one, two, dropped], "t2", undefined, intact)).toEqual({ reason: "no-raw-answer" });
  expect(forkPoint([one, dropped], "t2", "two", intact)).toEqual({ reason: "checkpoint-missing" });
  expect(forkPoint([one, two, cp("b2", "t2", "two"), dropped], "t2", "two", intact)).toEqual({ reason: "checkpoint-duplicate" });
  expect(forkPoint([one, two, dropped], "t2", "other", intact)).toEqual({ reason: "checkpoint-text", checkpoint: "b" });
  expect(forkPoint([one, two], "t2", "two", intact)).toEqual({ reason: "checkpoint-not-earlier", checkpoint: "b" });
  // A parent the transcript does not hold, or a loop, breaks the kept checkpoint's ancestry.
  const missing = new Map(intact).set("call-b", "gone");
  expect(forkPoint([one, two, dropped], "t2", "two", missing)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
  const loop = new Map(intact).set("call-b", "x").set("x", "call-b");
  expect(forkPoint([one, two, dropped], "t2", "two", loop)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
  expect(forkPoint([one, two, dropped], "t2", "two", new Map())).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
});

test("forkPoint: the text must match exactly, whitespace included", () => {
  expect(forkPoint([one, cp("b", "t2", " two"), dropped], "t2", "two", intact)).toEqual({ reason: "checkpoint-text", checkpoint: "b" });
  expect(forkPoint([one, two, dropped], "t2", "two\n", intact)).toEqual({ reason: "checkpoint-text", checkpoint: "b" });
});

test("forkPoint: an entry without a parentUuid key is not a root", () => {
  // undefined: the entry has no parentUuid key at all (sessions.ts keeps that apart from null).
  const keyless = new Map(intact).set("call-b", undefined);
  expect(forkPoint([one, two, dropped], "t2", "two", keyless)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
  const keylessCheckpoint = new Map(intact).set("b", undefined);
  expect(forkPoint([one, two, dropped], "t2", "two", keylessCheckpoint)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
});

test("forkPoint: the chain must pass through the checkpoint's own call entry", () => {
  // The result hangs off another branch: straight from the root, or from another answer's call.
  const offRoot = new Map(intact).set("b", "r");
  expect(forkPoint([one, two, dropped], "t2", "two", offRoot)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
  const otherCall = new Map(intact).set("b", "call-a");
  expect(forkPoint([one, two, dropped], "t2", "two", otherCall)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
  // A call entry the reader could not name never counts as passed.
  expect(forkPoint([one, { ...two, callUuid: undefined }, dropped], "t2", "two", intact)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
});

/** What the reader names each entry of `intact`: results, their calls, a user root. */
const kinds = new Map<string, "user" | "tool-result" | "call" | "assistant" | "other">([
  ["r", "user"],
  ...["a", "b", "b2", "c", "r2"].flatMap((id) => [[id, "tool-result"], [`call-${id}`, "call"]] as Array<[string, "tool-result" | "call"]>),
]);

test("forkPoint (H3): only assistant entries may stand between the checkpoint and its own call", () => {
  expect(forkPoint([one, two, dropped], "t2", "two", intact, kinds)).toEqual({ checkpoint: "b" });
  // Thinking or text the model wrote before the result: still the same turn.
  const thought = new Map(intact).set("b", "th").set("th", "call-b");
  expect(forkPoint([one, two, dropped], "t2", "two", thought, new Map(kinds).set("th", "assistant"))).toEqual({ checkpoint: "b" });
  // The result hung under the dropped call, whose chain still reaches the kept call.
  const underDropped = new Map(intact).set("b", "call-c").set("call-c", "call-b");
  expect(forkPoint([one, two, dropped], "t2", "two", underDropped, kinds)).toEqual({ reason: "checkpoint-crossed", checkpoint: "b" });
  // ...or under the next user turn.
  const underNext = new Map(intact).set("b", "u3").set("u3", "call-b");
  expect(forkPoint([one, two, dropped], "t2", "two", underNext, new Map(kinds).set("u3", "user"))).toEqual({ reason: "checkpoint-crossed", checkpoint: "b" });
  // Assistant entries only, but never the own call: the ancestry rule still holds.
  const strayAssistant = new Map(intact).set("b", "th").set("th", null);
  expect(forkPoint([one, two, dropped], "t2", "two", strayAssistant, new Map(kinds).set("th", "assistant"))).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
});
