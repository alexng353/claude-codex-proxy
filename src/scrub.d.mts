export type Scrubber = {
  scrub(text: string): string;
  scrubRequest<T>(request: T): T;
  names(): string[];
  loadFailures(): { count: number; files: string[] };
};
export function createScrubber(options?: {
  files?: string[];
  refreshMs?: number;
  load?: (file: string) => Iterable<[string, string]>;
  now?: () => number;
  onLoadFailure?: (file: string) => void;
}): Scrubber;
export function loadSecretFile(file: string): Map<string, string>;
export function loadSecretEntries(file: string): Array<[string, string]>;
export function readSecretEntries(file: string): Array<[string, string]>;
export class SecretLoadError extends Error {
  constructor(file: string, entries: Array<[string, string]>);
  entries: Array<[string, string]>;
}
export function credentialEntriesFromJson(text: string): Array<[string, string]>;
export function credentialEntriesFromYaml(text: string): Array<[string, string]>;
export function credentialEntriesFromToml(text: string): Array<[string, string]>;
export function credentialEntriesFromKeyFile(text: string): Array<[string, string]>;
export function expandSecretPaths(patterns: string[]): string[];
export function isSecretValue(name: string, value: string): boolean;
export function defaultSecretFiles(env?: Record<string, string | undefined>): string[];
export function scrubRequest<T>(request: T): T;
export function scrubText(text: string): string;
