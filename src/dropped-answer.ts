/**
 * Where to fork a worker's session after Codex dropped its last answer
 * (q proxy-steer-fork-resume).
 *
 * A steer that arrives while a request runs makes Codex drop the answer the proxy
 * returned and ask again with the steer appended. The worker's transcript holds that
 * answer, so it cannot continue; forking its session at the checkpoint of the answer
 * before keeps the cached prefix instead of replaying the whole chat.
 *
 * The checkpoint must be the one the answer before wrote: written during that answer's
 * own request, strictly earlier than the latest checkpoint (the dropped answer's), and
 * the only earlier checkpoint holding that answer's text. Anything else is a reason to
 * replay in full instead.
 */
import type { TranscriptCheckpoint } from "./sessions";
import type { DroppedAnswerReason } from "./worker-events";

export type ForkPoint = { checkpoint: string } | { reason: DroppedAnswerReason; checkpoint?: string };

/**
 * @param answer the answer before the dropped one, as the model wrote it
 * @param startBytes transcript size when that answer's request started
 * @param endBytes transcript size when the dropped answer's request started
 */
export function forkPoint(
  checkpoints: TranscriptCheckpoint[],
  answer: string | undefined,
  startBytes: number,
  endBytes: number,
): ForkPoint {
  if (answer === undefined) return { reason: "no-raw-answer" };
  const latest = checkpoints.at(-1);
  if (!latest) return { reason: "checkpoint-none" };
  // The last checkpoint written during the answer before's request is that answer's;
  // a correction's rejected answers come before it.
  const own = checkpoints.filter((entry) => entry.end > startBytes && entry.end <= endBytes).at(-1);
  if (!own) return { reason: "checkpoint-not-in-turn" };
  if (own.uuid === latest.uuid) return { reason: "checkpoint-not-earlier", checkpoint: own.uuid };
  const same = checkpoints.filter((entry) => entry.uuid !== latest.uuid && entry.text.trim() === answer.trim());
  if (same.length === 0) return { reason: "checkpoint-text", checkpoint: own.uuid };
  if (same.length > 1) return { reason: "checkpoint-ambiguous", checkpoint: own.uuid };
  if (same[0].uuid !== own.uuid) return { reason: "checkpoint-not-in-turn", checkpoint: own.uuid };
  return { checkpoint: own.uuid };
}
