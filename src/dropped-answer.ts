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
 */
import type { TranscriptCheckpoint } from "./sessions";
import type { DroppedAnswerReason } from "./worker-events";

type ForkPoint = { checkpoint: string } | { reason: DroppedAnswerReason; checkpoint?: string };

/**
 * @param answerId the kept answer's accepted StructuredOutput tool_use id
 * @param answer the kept answer as the model wrote it
 */
export function forkPoint(
  checkpoints: TranscriptCheckpoint[],
  answerId: string | undefined,
  answer: string | undefined,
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
  return { checkpoint: own.uuid };
}
