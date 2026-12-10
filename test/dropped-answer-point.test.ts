import { expect, test } from "bun:test";
import { forkPoint } from "../src/dropped-answer";

const cp = (uuid: string, toolUseId: string, text: string) => ({ uuid, toolUseId, text });
const one = cp("a", "t1", "one"), two = cp("b", "t2", "two"), dropped = cp("c", "t3", "three");
/** Every checkpoint reaches the root "r" through its own parent chain. */
const intact = new Map<string, string | null>([["r", null], ...["a", "b", "b2", "c", "r2"].map((id) => [id, "r"] as [string, string])]);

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
  const missing = new Map(intact).set("b", "gone");
  expect(forkPoint([one, two, dropped], "t2", "two", missing)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
  const loop = new Map(intact).set("b", "x").set("x", "b");
  expect(forkPoint([one, two, dropped], "t2", "two", loop)).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
  expect(forkPoint([one, two, dropped], "t2", "two", new Map())).toEqual({ reason: "checkpoint-ancestry", checkpoint: "b" });
});
