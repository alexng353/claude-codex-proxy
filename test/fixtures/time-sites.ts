/**
 * B-source (dhg3 design-r5 §4.2.1, T-L4): every time comparison reachable from the gate's
 * `armed`, found by reading hygiene.ts and gym.ts. A textual call graph: a function is reached
 * when its name appears in the body of a reached one. A site is a `<`, `<=`, `>` or `>=` whose
 * line also reads a time (`now`, `Date.parse(`, `ms(`, a `*Ms`/`At` value). Over-inclusive on
 * purpose: a listed site that is not a real time test just needs the kind `none`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Site = { file: string; fn: string; text: string };

const SRC = join(import.meta.dir, "..", "..", "src");
const FILES = ["hygiene.ts", "gym.ts"];

/** Top-level functions and arrow consts with their bodies, by name. */
function bodies(): Map<string, { file: string; body: string }> {
  const out = new Map<string, { file: string; body: string }>();
  for (const file of FILES) {
    const text = readFileSync(join(SRC, file), "utf8");
    const starts = [...text.matchAll(/^(?:export )?(?:async )?(?:function\s+([A-Za-z0-9_]+)|const\s+([A-Za-z0-9_]+)\s*(?::[^=]+)?=\s*(?:\([^)]*\)|[A-Za-z0-9_]+)\s*(?::[^=]+)?=>)/gm)];
    starts.forEach((m, i) => {
      const name = m[1] ?? m[2]!;
      const end = i + 1 < starts.length ? starts[i + 1]!.index! : text.length;
      out.set(name, { file, body: text.slice(m.index!, end) });
    });
  }
  return out;
}

const TIME = /\bnow\b|\bms\b|Date\.parse\(|\bms\(|[a-z]Ms\b|\bat\b|deadline|failedAt|until|syncedAt/;
const COMPARE = /[^=!<>]\s(<=?|>=?)\s/;

export function timeSites(roots = ["outstanding", "bypassActive"]): Site[] {
  const all = bodies();
  const reached = new Set<string>();
  const queue = [...roots];
  while (queue.length) {
    const name = queue.pop()!;
    if (reached.has(name) || !all.has(name)) continue;
    reached.add(name);
    const { body } = all.get(name)!;
    for (const other of all.keys()) if (!reached.has(other) && new RegExp(`\\b${other}\\b`).test(body.slice(body.indexOf("(")))) queue.push(other);
  }
  const sites: Site[] = [];
  for (const name of [...reached].sort()) {
    const { file, body } = all.get(name)!;
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")) continue;
      if (COMPARE.test(` ${line}`) && TIME.test(line)) sites.push({ file, fn: name, text: line.replace(/\s+/g, " ") });
    }
  }
  return sites;
}

if (import.meta.main) for (const s of timeSites()) console.log(`${s.file}\t${s.fn}\t${s.text}`);
