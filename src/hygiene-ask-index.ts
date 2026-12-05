/** Denial-only replicated knowledge: never tokens, authorization or model context. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withLock } from "./filelock";

export type AskDenial = { deliveryId: string; askId: string; slot: string; generation: number; engineId: string };
type Index = { entries: AskDenial[]; incomplete: string[] };
const pathFor = (statePath: string) => join(dirname(statePath), "hygiene-ask-index.json");
export function readAskIndex(statePath: string): Index {
  const path = pathFor(statePath);
  if (!existsSync(path)) return { entries: [], incomplete: [] };
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(value.entries) || !Array.isArray(value.incomplete)) throw new Error("ASK denial index unreadable");
  return value;
}
function editIndex(statePath: string, edit: (index: Index) => void): void {
  const path = pathFor(statePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withLock(`${path}.lock`, () => {
    const index = readAskIndex(statePath);
    edit(index);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(index), { mode: 0o600 });
    renameSync(temporary, path);
  });
}
export function registerAskDenial(statePath: string, entry: AskDenial): void {
  editIndex(statePath, index => {
    if (!index.entries.some(e => e.deliveryId === entry.deliveryId && e.engineId === entry.engineId)) index.entries.push(entry);
  });
}
export function noteAskIncomplete(statePath: string, deliveryId: string): void {
  editIndex(statePath, index => {
    if (!index.incomplete.includes(deliveryId) && index.incomplete.length < 128) index.incomplete.push(deliveryId);
  });
}
export function forgetAskIncomplete(statePath: string, deliveryId: string): void {
  editIndex(statePath, index => { index.incomplete = index.incomplete.filter(id => id !== deliveryId); });
}
