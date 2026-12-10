/**
 * Where to fork a worker's session after Codex dropped its last answer
 * (q proxy-steer-fork-resume).
 *
 * A steer that arrives while a request runs makes Codex drop the answer the proxy
 * returned and ask again with the steer appended. The worker's transcript holds that
 * answer, so it cannot continue; forking its session at the kept answer's checkpoint
 * keeps the cached prefix instead of replaying the whole chat.
 *
 * The kept answer is found by the StructuredOutput tool_use id the stream showed Claude
 * Code accepting, never by its text: tool-call answers are often empty, and a rejected
 * correction can repeat the accepted text. Its text is still checked, exactly, as a second
 * key. Its checkpoint's parent chain must pass through the entry that made its call and
 * end at an entry whose parentUuid is an explicit null, through entries the file holds:
 * a transcript missing part of the history the fork would resume, or a result hung on
 * another branch, never anchors one.
 */
import type { TranscriptCheckpoint } from "./sessions";
import type { DroppedAnswerReason } from "./worker-events";

type ForkPoint = { checkpoint: string } | { reason: DroppedAnswerReason; checkpoint?: string };

/**
 * @param answerId the kept answer's accepted StructuredOutput tool_use id
 * @param answer the kept answer as the model wrote it
 * @param parents every transcript entry's parent uuid (null at a root; undefined: no key)
 */
export function forkPoint(
  checkpoints: TranscriptCheckpoint[],
  answerId: string | undefined,
  answer: string | undefined,
  parents: ReadonlyMap<string, string | null | undefined>,
): ForkPoint {
  if (answerId === undefined) return { reason: "no-answer-id" };
  if (answer === undefined) return { reason: "no-raw-answer" };
  const matches = checkpoints.filter((entry) => entry.toolUseId === answerId);
  if (matches.length === 0) return { reason: "checkpoint-missing" };
  if (matches.length > 1) return { reason: "checkpoint-duplicate" };
  const [own] = matches;
  if (own.text !== answer) return { reason: "checkpoint-text", checkpoint: own.uuid };
  // The dropped answer's checkpoint must follow: never fork at the latest one.
  if (own.uuid === checkpoints.at(-1)!.uuid) return { reason: "checkpoint-not-earlier", checkpoint: own.uuid };
  const broken = { reason: "checkpoint-ancestry", checkpoint: own.uuid } as const;
  const seen = new Set<string>();
  let passedCall = false;
  for (let at: string = own.uuid; ; ) {
    if (seen.has(at) || !parents.has(at)) return broken;
    seen.add(at);
    if (own.callUuid !== undefined && at === own.callUuid) passedCall = true;
    const parent = parents.get(at);
    // A missing key is not a root: only an explicit null ends the chain.
    if (parent === undefined) return broken;
    if (parent === null) break;
    at = parent;
  }
  if (!passedCall) return broken;
  return { checkpoint: own.uuid };
}
