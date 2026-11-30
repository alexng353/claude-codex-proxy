import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createScrubber,
  credentialEntriesFromJson,
  credentialEntriesFromKeyFile,
  credentialEntriesFromToml,
  credentialEntriesFromYaml,
  expandSecretPaths,
  isSecretValue,
  loadSecretEntries,
  loadSecretFile,
  readSecretEntries,
} from "../src/scrub.mjs";

// Fakes are assembled at runtime so the source never holds a token-shaped
// literal for push protection or scanners to flag.
const repeat = (chars: string, length: number) =>
  Array.from({ length }, (_, index) => chars[index % chars.length]).join("");
const FAKE_GH = "gh" + "p_" + repeat("Ab3dE", 36);
const FAKE_CF = repeat("Zq9xW_k2", 40);
const FAKE_R2_SECRET = repeat("0a1b2c3d4e5f", 64);
const FAKE_MG = "ke" + "y-" + repeat("0123456789abcdef", 32);

let directory = "";
let shellFile = "";
let dotenvFile = "";

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "scrub-test-"));
  shellFile = join(directory, "secrets.zsh");
  dotenvFile = join(directory, "service.env");
  await writeFile(
    shellFile,
    [
      `export GITHUB_TOKEN=${FAKE_GH}`,
      `export GH_NPM_TOKEN=$GITHUB_TOKEN`,
      `export CF_API_TOKEN="${FAKE_CF}"`,
      `export SHORT=abc`,
      "set -x",
      'echo "noise that must not break loading"',
    ].join("\n"),
  );
  await writeFile(
    dotenvFile,
    [
      `CLOUDFLARE_R2_SECRET_ACCESS_KEY='${FAKE_R2_SECRET}'`,
      "PORT=8080",
      "DATA_DIR=/home/someone/.local/share/thing-with-a-long-path",
    ].join("\n"),
  );
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("loading", () => {
  test("sources shell files and resolves derived values", () => {
    const vars = loadSecretFile(shellFile);
    expect(vars.get("GITHUB_TOKEN")).toBe(FAKE_GH);
    expect(vars.get("GH_NPM_TOKEN")).toBe(FAKE_GH);
    expect(vars.get("CF_API_TOKEN")).toBe(FAKE_CF);
    expect(vars.has("HOME")).toBe(false);
  });

  test("parses dotenv files", () => {
    expect(loadSecretFile(dotenvFile).get("CLOUDFLARE_R2_SECRET_ACCESS_KEY")).toBe(
      FAKE_R2_SECRET,
    );
  });

  test("missing files are empty", () => {
    expect(loadSecretFile(join(directory, "absent.zsh")).size).toBe(0);
  });

  test("commented-out exports in shell files stay redacted", () => {
    const retired = "FAKE-retired-" + repeat("r3T1", 20);
    const file = join(directory, "retired.zsh");
    writeFileSync(
      file,
      [
        "# 2026-10-26: disabled, shadows another login",
        `# export RETIRED_API_TOKEN=${retired}`,
        `#export QUOTED_SECRET="${retired}-q"`,
        "# export DERIVED_TOKEN=$OTHER_TOKEN",
        "# just a comment about export FOO=bar baz",
      ].join("\n"),
    );
    // The shell loader also reports SHLVL; isSecretValue drops it later.
    expect(loadSecretEntries(file).filter(([name]) => name !== "SHLVL")).toEqual([
      ["RETIRED_API_TOKEN", retired],
      ["QUOTED_SECRET", `${retired}-q`],
    ]);
    expect(createScrubber({ files: [file] }).scrub(`saw ${retired} once`)).toBe(
      "saw [REDACTED:RETIRED_API_TOKEN] once",
    );
  });

  test("keeps ordinary config readable", () => {
    expect(isSecretValue("PORT", "8080")).toBe(false);
    expect(isSecretValue("DATA_DIR", "/home/someone/.local/share/thing")).toBe(false);
    expect(isSecretValue("SHORT", "abc")).toBe(false);
    expect(isSecretValue("MG_API_KEY", FAKE_MG)).toBe(true);
  });
});

describe("structured credential files", () => {
  const ACCESS = "FAKE-access-" + repeat("a1B2", 40);
  const REFRESH = "FAKE-refresh-" + repeat("c3D4", 40);
  const OTHER_ACCESS = "FAKE-other-" + repeat("e5F6", 40);
  const CLIENT_SECRET = "FAKE-client-" + repeat("g7H8", 32);

  test("JSON keeps credential leaves only, including repeated names", () => {
    const text = JSON.stringify({
      user: { accessToken: ACCESS, refreshToken: REFRESH, id: "user-0000-1111-2222", tokenExpiresAt: 1 },
      mcpOAuth: {
        a: { serverUrl: "https://mcp.example.test/mcp", accessToken: OTHER_ACCESS, clientSecret: CLIENT_SECRET },
        b: { accessToken: "", token_type: "Bearer-bearer-bearer" },
      },
      projects: [{ path: "/home/someone/code/thing" }],
    });
    expect(credentialEntriesFromJson(text)).toEqual([
      ["accessToken", ACCESS],
      ["refreshToken", REFRESH],
      ["accessToken", OTHER_ACCESS],
      ["clientSecret", CLIENT_SECRET],
      ["accessToken", ""],
    ]);
    expect(credentialEntriesFromJson("{not json")).toEqual([]);
  });

  test("YAML reads gh-style nested tokens and ignores other keys", () => {
    const text = [
      "github.com:",
      "    users:",
      "        someone:",
      `            oauth_token: ${ACCESS}`,
      "    git_protocol: https",
      `    oauth_token: "${REFRESH}" # quoted`,
      `    password: '${CLIENT_SECRET}'`,
      "    user: someone",
    ].join("\n");
    expect(credentialEntriesFromYaml(text)).toEqual([
      ["oauth_token", ACCESS],
      ["oauth_token", REFRESH],
      ["password", CLIENT_SECRET],
    ]);
  });

  test("TOML reads wrangler-style tokens and ignores tables and dates", () => {
    const text = [
      `oauth_token = "${ACCESS}"`,
      'expiration_time = "2030-01-01T00:00:00.000Z"',
      `refresh_token = '${REFRESH}'`,
      'scopes = [ "account:read" ]',
      "[env.prod]",
      `api_key = "${CLIENT_SECRET}"`,
    ].join("\n");
    expect(credentialEntriesFromToml(text)).toEqual([
      ["oauth_token", ACCESS],
      ["refresh_token", REFRESH],
      ["api_key", CLIENT_SECRET],
    ]);
  });

  const armor = (kind: string) =>
    [
      `-----BEGIN PGP ${kind} KEY BLOCK-----`,
      "Comment: FAKE test key, not a real key",
      "",
      repeat("FAKEkeyLINEone0", 64),
      repeat("FAKEkeyLINEtwo1", 64),
      "=AbCd",
      `-----END PGP ${kind} KEY BLOCK-----`,
    ].join("\n");

  test("armored private keys yield body lines; public keys yield nothing", () => {
    expect(credentialEntriesFromKeyFile(armor("PRIVATE")).map(([, value]) => value)).toEqual([
      repeat("FAKEkeyLINEone0", 64),
      repeat("FAKEkeyLINEtwo1", 64),
    ]);
    expect(credentialEntriesFromKeyFile(armor("PUBLIC"))).toEqual([]);
  });

  test("a bare one-line API key file is its secret (alex-0229)", () => {
    const key = "ak" + "_" + repeat("FAKEapiKEY9", 40);
    expect(credentialEntriesFromKeyFile(`${key}\n`)).toEqual([["API_KEY", key]]);
    expect(credentialEntriesFromKeyFile("short\n")).toEqual([]);
    expect(credentialEntriesFromKeyFile("two words here and more\n")).toEqual([]);
  });

  test("PGP private key blocks are redacted by shape, whole or truncated", () => {
    const s = createScrubber({ files: [] });
    const whole = s.scrub(`a\n${armor("PRIVATE")}\nb`);
    expect(whole).toBe("a\n[REDACTED:private-key]\nb");
    const truncated = armor("PRIVATE").split("\n").slice(0, 4).join("\n");
    expect(s.scrub(truncated)).not.toContain("FAKEkeyLINEone0");
  });

  test("globs expand per refresh, and missing files and dirs are harmless", async () => {
    const root = await mkdtemp(join(tmpdir(), "scrub-glob-"));
    try {
      const pattern = join(root, "accounts/*/.credentials.json");
      const missing = join(root, "nope/config.toml");
      expect(expandSecretPaths([pattern])).toEqual([]);
      expect(loadSecretEntries(missing)).toEqual([]);
      let clock = 0;
      const s = createScrubber({ files: [pattern, missing], refreshMs: 1000, now: () => clock });
      expect(s.scrub(`x ${ACCESS}`)).toBe(`x ${ACCESS}`);
      mkdirSync(join(root, "accounts/one"), { recursive: true });
      writeFileSync(
        join(root, "accounts/one/.credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: ACCESS, refreshToken: REFRESH, scopes: ["user:inference"] } }),
      );
      clock = 2000;
      expect(s.scrub(`x ${ACCESS} ${REFRESH} user:inference`)).toBe(
        "x [REDACTED:accessToken] [REDACTED:refreshToken] user:inference",
      );
      // A rotated token is picked up and the retired one stays redacted.
      writeFileSync(
        join(root, "accounts/one/.credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: OTHER_ACCESS, refreshToken: REFRESH, pad: 1 } }),
      );
      clock = 4000;
      expect(s.scrub(`${ACCESS} ${OTHER_ACCESS}`)).toBe("[REDACTED:accessToken] [REDACTED:accessToken]");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("dispatches on extension through loadSecretEntries", async () => {
    const root = await mkdtemp(join(tmpdir(), "scrub-ext-"));
    try {
      writeFileSync(join(root, "hosts.yml"), `host:\n  oauth_token: ${ACCESS}\n`);
      writeFileSync(join(root, "default.toml"), `oauth_token = "${REFRESH}"\n`);
      writeFileSync(join(root, "client.json"), JSON.stringify({ url: "http://x", token: CLIENT_SECRET }));
      writeFileSync(join(root, "private.key"), armor("PRIVATE"));
      expect(loadSecretEntries(join(root, "hosts.yml"))).toEqual([["oauth_token", ACCESS]]);
      expect(loadSecretEntries(join(root, "default.toml"))).toEqual([["oauth_token", REFRESH]]);
      expect(loadSecretEntries(join(root, "client.json"))).toEqual([["token", CLIENT_SECRET]]);
      expect(loadSecretEntries(join(root, "private.key"))).toHaveLength(2);
      expect(loadSecretEntries(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("scrubbing", () => {
  const scrubber = () => createScrubber({ files: [shellFile, dotenvFile] });

  test("replaces known values with their names, including xtrace lines", () => {
    const trace = [
      `+/home/a/.config/zsh/secrets.zsh:1> export GITHUB_TOKEN=${FAKE_GH}`,
      `+/home/a/.config/zsh/secrets.zsh:3> export CF_API_TOKEN=${FAKE_CF}`,
      `aws s3 ls --secret ${FAKE_R2_SECRET}`,
    ].join("\n");
    const out = scrubber().scrub(trace);
    for (const value of [FAKE_GH, FAKE_CF, FAKE_R2_SECRET]) expect(out).not.toContain(value);
    expect(out).toContain("[REDACTED:GH_NPM_TOKEN|GITHUB_TOKEN]");
    expect(out).toContain("[REDACTED:CF_API_TOKEN]");
    expect(out).toContain("[REDACTED:CLOUDFLARE_R2_SECRET_ACCESS_KEY]");
  });

  test("redacts token shapes that are not configured", () => {
    const s = createScrubber({ files: [] });
    const samples = {
      github: "github" + "_pat_" + repeat("A1b2C3", 60),
      npm: "np" + "m_" + repeat("x9Y8z7", 36),
      hf: "h" + "f_" + repeat("Q1w2E3", 34),
      aws: "AK" + "IA" + repeat("ABCDEFG234567", 16),
      mailgun: FAKE_MG,
      cloudflare: `CLOUDFLARE_API_TOKEN=${repeat("r4T5y6_U", 40)}`,
      json: `{"aws_secret_access_key": "${repeat("wJalr9XUtn", 40)}"}`,
      pem: `-----BEGIN OPENSSH PRIVATE KEY-----\n${repeat("b3BlbnNzaC1rZXk", 70)}\n-----END OPENSSH PRIVATE KEY-----`,
      truncatedPem: `-----BEGIN RSA PRIVATE KEY-----\n${repeat("MIIEpAIBAAKCAQEA", 64)}`,
    };
    for (const [kind, sample] of Object.entries(samples)) {
      const out = s.scrub(`before ${sample} after`);
      expect(out, kind).toContain("[REDACTED:");
      expect(out, kind).toContain("before ");
      expect(out, kind).toContain(" after");
      expect(out, kind).not.toContain(sample.slice(-12));
    }
  });

  test("leaves ordinary text alone", () => {
    const s = createScrubber({ files: [] });
    const text = [
      "max_tokens: unlimited",
      "commit 0bae7f5 perf: reuse Claude process across tool calls",
      "sha256:4d8799d3ca0e642c0c8079063f1c0214a71e47039bdd8a3d82f90f1fdeba06fa",
      "GITHUB_TOKEN=$GITHUB_TOKEN",
      "See https://github.com/alexng353/claude-codex-proxy/pull/12",
    ].join("\n");
    expect(s.scrub(text)).toBe(text);
  });

  test("walks requests copy-on-write and skips opaque fields", () => {
    const s = scrubber();
    const clean = { model: "m", input: [{ type: "message", content: "hi there friend" }] };
    expect(s.scrubRequest(clean)).toBe(clean);
    const image = `data:image/png;base64,${FAKE_GH}`;
    const request = {
      model: "m",
      instructions: `token ${FAKE_GH}`,
      input: [
        { type: "function_call", arguments: JSON.stringify({ cmd: `curl -H 'Authorization: ${FAKE_CF}'` }) },
        { type: "function_call_output", output: [{ type: "input_text", text: FAKE_R2_SECRET }] },
        { type: "message", content: [{ type: "input_image", image_url: image }] },
        { type: "compaction", encrypted_content: FAKE_GH },
      ],
      tools: [{ type: "function", description: FAKE_GH }],
    };
    const before = JSON.stringify(request);
    const out = s.scrubRequest(request);
    expect(JSON.stringify(request)).toBe(before);
    const sent = JSON.stringify({ ...out, tools: [] });
    expect(out.input[2]).toBe(request.input[2]);
    expect(out.input[3]).toBe(request.input[3]);
    expect(sent).not.toContain(FAKE_CF);
    expect(sent).not.toContain(FAKE_R2_SECRET);
    expect(out.instructions).toBe("token [REDACTED:GH_NPM_TOKEN|GITHUB_TOKEN]");
  });

  test("picks up rotated values and keeps retired ones", () => {
    const file = join(directory, "rotating.env");
    writeFileSync(file, "SERVICE_API_TOKEN=first-Value-123456\n");
    let clock = 0;
    let loads = 0;
    const s = createScrubber({
      files: [file],
      refreshMs: 1000,
      now: () => clock,
      load: (path) => {
        loads++;
        return loadSecretFile(path);
      },
    });
    expect(s.scrub("x first-Value-123456")).toBe("x [REDACTED:SERVICE_API_TOKEN]");
    // An unchanged file is not reloaded, even after the interval.
    clock = 5000;
    s.scrub("nothing to see here");
    expect(loads).toBe(1);
    writeFileSync(file, "SERVICE_API_TOKEN=second-Value-6543210\n");
    // Inside the interval the change is not yet seen.
    clock = 5500;
    expect(s.scrub("y second-Value-6543210")).toContain("second-Value");
    clock = 7000;
    expect(s.scrub("y second-Value-6543210")).toBe("y [REDACTED:SERVICE_API_TOKEN]");
    expect(s.scrub("x first-Value-123456")).toBe("x [REDACTED:SERVICE_API_TOKEN]");
    expect(s.names()).toEqual(["SERVICE_API_TOKEN"]);
  });

  test("adds negligible latency on a large request", () => {
    const s = scrubber();
    const chunk = "ordinary tool output line with paths /usr/lib and numbers 12345\n";
    const input = Array.from({ length: 400 }, (_, index) => ({
      type: "function_call_output",
      call_id: `call_${index}`,
      output: chunk.repeat(40),
    }));
    const request = { model: "m", input };
    s.scrubRequest(request);
    const started = performance.now();
    const out = s.scrubRequest(request);
    const elapsed = performance.now() - started;
    expect(out).toBe(request);
    // About 1 MB of history.
    expect(elapsed).toBeLessThan(100);
  });
});

describe("load failures", () => {
  const FAKE_FLAKY = "flaky-" + repeat("Qw7eRt", 8);

  test("a load that fails once is retried, not stamped as read", () => {
    const file = join(directory, "flaky.env");
    writeFileSync(file, "# placeholder\n");
    let clock = 0;
    let loads = 0;
    const failed: string[] = [];
    const s = createScrubber({
      files: [file],
      refreshMs: 1000,
      now: () => clock,
      onLoadFailure: (path) => failed.push(path),
      load: () => {
        loads++;
        if (loads === 1) throw new Error("transient");
        return [["FLAKY_API_TOKEN", FAKE_FLAKY]];
      },
    });
    expect(s.scrub(`x ${FAKE_FLAKY}`)).toContain(FAKE_FLAKY);
    expect(s.loadFailures()).toEqual({ count: 1, files: [file] });
    expect(failed).toEqual([file]);
    // The file has not changed, but its last load failed, so it is read again.
    clock = 1000;
    expect(s.scrub(`x ${FAKE_FLAKY}`)).toBe("x [REDACTED:FLAKY_API_TOKEN]");
    expect(loads).toBe(2);
    expect(s.loadFailures()).toEqual({ count: 1, files: [] });
    // Once loaded, an unchanged file is not read again.
    clock = 2000;
    s.scrub("nothing to see here");
    expect(loads).toBe(2);
  });

  test("an unreadable file is retried after it becomes readable", () => {
    const file = join(directory, "locked.env");
    writeFileSync(file, `LOCKED_API_TOKEN=${FAKE_FLAKY}\n`);
    chmodSync(file, 0o000);
    let clock = 0;
    const s = createScrubber({ files: [file], refreshMs: 1000, now: () => clock, onLoadFailure: () => {} });
    try {
      expect(s.scrub(`x ${FAKE_FLAKY}`)).toContain(FAKE_FLAKY);
      expect(s.loadFailures()).toEqual({ count: 1, files: [file] });
    } finally {
      // chmod changes ctime only: mtime and size, the refresh stamp, stay put.
      chmodSync(file, 0o600);
    }
    clock = 1000;
    expect(s.scrub(`x ${FAKE_FLAKY}`)).toBe("x [REDACTED:LOCKED_API_TOKEN]");
    expect(s.loadFailures()).toEqual({ count: 1, files: [] });
  });

  test("the strict loader throws on a failed read; the lenient one stays empty", () => {
    const file = join(directory, "locked2.env");
    writeFileSync(file, `LOCKED_API_TOKEN=${FAKE_FLAKY}\n`);
    chmodSync(file, 0o000);
    try {
      expect(() => readSecretEntries(file)).toThrow();
      expect(loadSecretEntries(file)).toEqual([]);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readSecretEntries(file)).toEqual([["LOCKED_API_TOKEN", FAKE_FLAKY]]);
  });

  test("a shell file that kills its zsh is a failure, not an empty file", () => {
    const file = join(directory, "exits.zsh");
    writeFileSync(file, `export EXITS_API_TOKEN=${FAKE_FLAKY}\nexit 3\n`);
    expect(() => readSecretEntries(file)).toThrow();
  });

  test("a missing file is not a load failure", () => {
    const absent = join(directory, "absent.env");
    const s = createScrubber({ files: [absent], onLoadFailure: () => {} });
    s.scrub("some text long enough");
    expect(s.loadFailures()).toEqual({ count: 0, files: [] });
    expect(readSecretEntries(absent)).toEqual([]);
  });

  // M3: a hanging shell load blocks the event loop for its 5 s timeout, so
  // retries are timed from when a load ends and capped across all files.
  test("retry: two hanging files are not reloaded by the very next call", () => {
    const a = join(directory, "hang-a.env");
    const b = join(directory, "hang-b.env");
    writeFileSync(a, "# a\n");
    writeFileSync(b, "# b\n");
    let clock = 0;
    let loads = 0;
    const s = createScrubber({
      files: [a, b],
      refreshMs: 5000,
      now: () => clock,
      onLoadFailure: () => {},
      load: () => {
        loads++;
        clock += 5000; // a load that hits the 5 s timeout
        throw new Error("timed out");
      },
    });
    s.scrub("some text long enough");
    expect(loads).toBe(2);
    s.scrub("some text long enough");
    expect(loads).toBe(2);
  });

  test("retry: many strings in one scrubRequest cause at most one refresh", () => {
    const file = join(directory, "hang-c.env");
    writeFileSync(file, "# c\n");
    let clock = 0;
    let loads = 0;
    const s = createScrubber({
      files: [file],
      refreshMs: 5000,
      now: () => clock,
      onLoadFailure: () => {},
      load: () => {
        loads++;
        clock += 6000;
        throw new Error("timed out");
      },
    });
    const input = Array.from({ length: 50 }, (_, index) => ({
      type: "function_call_output",
      call_id: `call_${index}`,
      output: `ordinary output number ${index} long enough`,
    }));
    s.scrubRequest({ model: "m", input });
    expect(loads).toBe(1);
  });

  test("retry: at most one unchanged failed file is retried per 60 s, oldest first", () => {
    const paths = [0, 1, 2, 3, 4].map((index) => join(directory, `budget-${index}.env`));
    for (const path of paths) writeFileSync(path, "# x\n");
    let clock = 0;
    const loads: Array<[number, string]> = [];
    let reported = 0;
    const s = createScrubber({
      files: paths,
      refreshMs: 1000,
      now: () => clock,
      onLoadFailure: () => reported++,
      load: (path) => {
        loads.push([clock, path]);
        throw new Error("broken");
      },
    });
    for (clock = 0; clock <= 120_000; clock += 1000) s.scrub("some text long enough");
    // Five first loads, then one retry at the next refresh and one a minute later.
    expect(loads.map(([at]) => at)).toEqual([0, 0, 0, 0, 0, 1000, 61_000]);
    expect(loads[5][1]).toBe(paths[0]);
    expect(loads[6][1]).toBe(paths[1]);
    expect(s.loadFailures()).toEqual({ count: 7, files: [...paths].sort() });
    // Reported once per failing spell, not once per retry.
    expect(reported).toBe(5);
  });

  test("retry: a failed file that changes is read at once, outside the budget", () => {
    const paths = [join(directory, "budget-x.env"), join(directory, "budget-y.env")];
    for (const path of paths) writeFileSync(path, "# x\n");
    let clock = 0;
    const loads: Array<[number, string]> = [];
    const s = createScrubber({
      files: paths,
      refreshMs: 1000,
      now: () => clock,
      onLoadFailure: () => {},
      load: (path) => {
        loads.push([clock, path]);
        throw new Error("broken");
      },
    });
    s.scrub("some text long enough");
    clock = 1000;
    s.scrub("some text long enough"); // the one budgeted retry
    writeFileSync(paths[1], "# changed, longer\n");
    clock = 2000;
    s.scrub("some text long enough");
    expect(loads).toEqual([
      [0, paths[0]],
      [0, paths[1]],
      [1000, paths[0]],
      [2000, paths[1]],
    ]);
  });

  // M1: a shell file whose zsh fails still yields its commented exports.
  const FAKE_COMMENTED = "commented-" + repeat("Zx4cVb", 8);

  test("shell failure: commented exports still load, and the failure is counted", () => {
    const file = join(directory, "commented-exit.zsh");
    writeFileSync(file, `# export COMMENTED_API_TOKEN=${FAKE_COMMENTED}\nexit 3\n`);
    let error: unknown;
    try {
      readSecretEntries(file);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as { entries?: unknown }).entries).toEqual([["COMMENTED_API_TOKEN", FAKE_COMMENTED]]);
    expect(loadSecretEntries(file)).toEqual([["COMMENTED_API_TOKEN", FAKE_COMMENTED]]);
    let clock = 0;
    const s = createScrubber({ files: [file], refreshMs: 1000, now: () => clock, onLoadFailure: () => {} });
    expect(s.scrub(`x ${FAKE_COMMENTED}`)).toBe("x [REDACTED:COMMENTED_API_TOKEN]");
    expect(s.loadFailures()).toEqual({ count: 1, files: [file] });
    // Unstamped: the next refresh tries it again.
    clock = 1000;
    s.scrub("some text long enough");
    expect(s.loadFailures()).toEqual({ count: 2, files: [file] });
  });

  test(
    "shell failure: a zsh timeout still yields commented exports",
    () => {
      const file = join(directory, "commented-sleep.zsh");
      writeFileSync(file, `# export COMMENTED_API_TOKEN=${FAKE_COMMENTED}\nsleep 6\n`);
      let error: unknown;
      try {
        readSecretEntries(file);
      } catch (caught) {
        error = caught;
      }
      expect((error as { entries?: unknown }).entries).toEqual([["COMMENTED_API_TOKEN", FAKE_COMMENTED]]);
    },
    15_000,
  );

  // M2: malformed JSON is a failed load, not an empty file.
  test("malformed JSON: counted, unstamped, and read again once it parses", () => {
    const file = join(directory, "broken.json");
    const valid = JSON.stringify({ api_token: FAKE_FLAKY });
    const broken = valid.slice(0, -1) + "]";
    expect(broken.length).toBe(valid.length);
    writeFileSync(file, broken);
    const pinned = new Date(1_700_000_000_000);
    utimesSync(file, pinned, pinned);
    expect(() => readSecretEntries(file)).toThrow();
    expect(loadSecretEntries(file)).toEqual([]);
    expect(credentialEntriesFromJson(broken)).toEqual([]);
    let clock = 0;
    const s = createScrubber({ files: [file], refreshMs: 1000, now: () => clock, onLoadFailure: () => {} });
    expect(s.scrub(`x ${FAKE_FLAKY}`)).toContain(FAKE_FLAKY);
    expect(s.loadFailures()).toEqual({ count: 1, files: [file] });
    // Same size and mtime: only an unstamped file is read again.
    writeFileSync(file, valid);
    utimesSync(file, pinned, pinned);
    expect(statSync(file).mtimeMs).toBe(pinned.getTime());
    clock = 1000;
    expect(s.scrub(`x ${FAKE_FLAKY}`)).toBe("x [REDACTED:api_token]");
    expect(s.loadFailures()).toEqual({ count: 1, files: [] });
  });

  // A file that loaded at stamp A and then failed must not keep stamp A: if
  // it returns to the same mtime and size with new content, it is read again.
  test("a failed load clears the old stamp, so a revert to it with new content is read", () => {
    const file = join(directory, "revert.json");
    const first = "first-" + repeat("Hj5kLm", 8);
    const second = "secnd-" + repeat("Pq8rSt", 8);
    expect(second.length).toBe(first.length);
    const pinned = new Date(1_700_000_000_000);
    writeFileSync(file, JSON.stringify({ api_token: first }));
    utimesSync(file, pinned, pinned);
    let clock = 0;
    const s = createScrubber({ files: [file], refreshMs: 1000, now: () => clock, onLoadFailure: () => {} });
    expect(s.scrub(`x ${first}`)).toBe("x [REDACTED:api_token]");
    // Malformed, at a different size and mtime: a counted failure.
    writeFileSync(file, JSON.stringify({ api_token: first }) + "]");
    const later = new Date(1_700_000_100_000);
    utimesSync(file, later, later);
    clock = 1000;
    s.scrub("some text long enough");
    expect(s.loadFailures()).toEqual({ count: 1, files: [file] });
    // Back to the first size and mtime, with a new token.
    writeFileSync(file, JSON.stringify({ api_token: second }));
    utimesSync(file, pinned, pinned);
    clock = 2000;
    expect(s.scrub(`y ${second}`)).toBe("y [REDACTED:api_token]");
    expect(s.loadFailures()).toEqual({ count: 1, files: [] });
  });
});
