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
 * correction can repeat the accepted text. Its text is still checked as a second key.
 * Its checkpoint must reach the transcript's root through entries the file holds, so a
 * transcript missing part of the history the fork would resume never anchors one.
 */
import type { TranscriptCheckpoint } from "./sessions";
import type { DroppedAnswerReason } from "./worker-events";

type ForkPoint = { checkpoint: string } | { reason: DroppedAnswerReason; checkpoint?: string };

/**
 * @param answerId the kept answer's accepted StructuredOutput tool_use id
 * @param answer the kept answer as the model wrote it
 * @param parents every transcript entry's parent uuid (null at a root)
 */
export function forkPoint(
  checkpoints: TranscriptCheckpoint[],
  answerId: string | undefined,
  answer: string | undefined,
  parents: ReadonlyMap<string, string | null>,
): ForkPoint {
  if (answerId === undefined) return { reason: "no-answer-id" };
  if (answer === undefined) return { reason: "no-raw-answer" };
  const matches = checkpoints.filter((entry) => entry.toolUseId === answerId);
  if (matches.length === 0) return { reason: "checkpoint-missing" };
  if (matches.length > 1) return { reason: "checkpoint-duplicate" };
  const [own] = matches;
  if (own.text.trim() !== answer.trim()) return { reason: "checkpoint-text", checkpoint: own.uuid };
  // The dropped answer's checkpoint must follow: never fork at the latest one.
  if (own.uuid === checkpoints.at(-1)!.uuid) return { reason: "checkpoint-not-earlier", checkpoint: own.uuid };
  const seen = new Set<string>();
  for (let at: string | null = own.uuid; at !== null; at = parents.get(at) ?? null) {
    if (seen.has(at) || !parents.has(at)) return { reason: "checkpoint-ancestry", checkpoint: own.uuid };
    seen.add(at);
  }
  return { checkpoint: own.uuid };
}
