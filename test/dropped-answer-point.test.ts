import { expect, test } from "bun:test";
import { forkPoint } from "../src/dropped-answer";

const cp = (uuid: string, toolUseId: string, text: string) => ({ uuid, toolUseId, text });
const one = cp("a", "t1", "one"), two = cp("b", "t2", "two"), dropped = cp("c", "t3", "three");

test("forkPoint: the kept id's checkpoint", () => {
  expect(forkPoint([one, two, dropped], "t2", "two")).toEqual({ checkpoint: "b" });
  // Empty text is fine: the id is the identity.
  expect(forkPoint([cp("a", "t1", ""), cp("b", "t2", ""), dropped], "t2", "")).toEqual({ checkpoint: "b" });
  // A rejected attempt with the same text never wins.
  expect(forkPoint([one, cp("r", "tr", "two"), two, dropped], "t2", "two")).toEqual({ checkpoint: "b" });
});

test("forkPoint: each check falls back on its own", () => {
  expect(forkPoint([one, two, dropped], undefined, "two")).toEqual({ reason: "no-answer-id" });
  expect(forkPoint([one, two, dropped], "t2", undefined)).toEqual({ reason: "no-raw-answer" });
  expect(forkPoint([one, dropped], "t2", "two")).toEqual({ reason: "checkpoint-missing" });
  expect(forkPoint([one, two, cp("b2", "t2", "two"), dropped], "t2", "two")).toEqual({ reason: "checkpoint-duplicate" });
  expect(forkPoint([one, two, dropped], "t2", "other")).toEqual({ reason: "checkpoint-text", checkpoint: "b" });
  expect(forkPoint([one, two], "t2", "two")).toEqual({ reason: "checkpoint-not-earlier", checkpoint: "b" });
});
