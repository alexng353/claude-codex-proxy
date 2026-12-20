import { describe, expect, spyOn, test } from "bun:test";
import {
  COMPUTER_TOOL_NAME,
  deltaRequest,
  encodeCompaction,
  isCompactionRequest,
  outputSchema,
  prepareClaudePrompt,
  requestToPrompt,
  SUMMARY_PREFIX,
  toolDescriptors,
  validateCompactionItems,
  validateRequest,
} from "../src/request";

describe("Responses request adapter", () => {
  test("preserves conversation items and tool results", () => {
    const prompt = requestToPrompt({
      model: "sonnet",
      instructions: "Be concise",
      input: [
        { role: "user", content: [{ type: "input_text", text: "List files" }] },
        {
          type: "function_call",
          name: "shell",
          call_id: "call_1",
          arguments: '{"cmd":"ls"}',
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: "README.md",
        },
      ],
      tools: [
        {
          type: "function",
          name: "shell",
          description: "Run a command",
          parameters: { type: "object" },
        },
      ],
    });
    expect(prompt).toContain("<instructions>\nBe concise");
    expect(prompt).toContain(
      '<assistant_tool_call name="shell" call_id="call_1">',
    );
    expect(prompt).toContain('<tool_result call_id="call_1">\nREADME.md');
    expect(prompt).toContain(
      "Return Codex-provided tool requests in tool_calls",
    );
  });

  test("keeps tool names out of the cache-heading output schema", () => {
    const schema = JSON.stringify(
      outputSchema([{ type: "custom", name: "apply_patch" }]),
    );
    expect(schema).not.toContain("enum");
    expect(schema).toBe(
      JSON.stringify(outputSchema([{ type: "function", name: "other" }])),
    );
    expect(JSON.stringify(outputSchema([]))).toContain('"maxItems":0');
  });

  test("normalizes computer and namespaced tools", () => {
    const tools = [
      { type: "computer" },
      {
        type: "namespace",
        name: "browser",
        tools: [
          { type: "function", name: "open", parameters: { type: "object" } },
        ],
      },
    ];
    expect(toolDescriptors(tools)).toEqual([
      expect.objectContaining({
        proxyName: COMPUTER_TOOL_NAME,
        type: "computer",
      }),
      expect.objectContaining({
        proxyName: "browser.open",
        name: "open",
        namespace: "browser",
      }),
    ]);
    expect(
      requestToPrompt({ model: "sonnet", input: "open a page", tools }),
    ).not.toContain("undefined");
  });

  test("normalizes deferred Codex tool search", () => {
    const tools = [
      { type: "tool_search", description: "Search deferred tools" },
    ];
    expect(toolDescriptors(tools)).toEqual([
      expect.objectContaining({
        proxyName: "__codex_tool_search",
        type: "tool_search",
      }),
    ]);
  });

  test("bounds Claude image bytes and dimensions while preserving small images", async () => {
    const small = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==",
      "base64",
    );
    const medium = await new Bun.Image(small).resize(1296, 864).png({ compressionLevel: 0 }).buffer();
    expect(medium.length).toBeGreaterThan(4_400_000);
    expect(medium.length).toBeLessThan(4_600_000);
    const large = await new Bun.Image(small).resize(1800, 1200).png({ compressionLevel: 0 }).buffer();
    const wide = await new Bun.Image(small).resize(9000, 900).png().buffer();
    expect(large.length).toBeGreaterThan(5_000_000);
    expect(wide.length).toBeLessThan(5_000_000);
    const prepared = await prepareClaudePrompt({
      model: "sonnet",
      input: [{
        role: "user",
        content: [small, medium, large, wide].map((image) => ({
          type: "input_image",
          image_url: "data:image/png;base64," + image.toString("base64"),
        })),
      }],
    });
    const images = prepared.content.filter((block) => block.type === "image");
    expect(images).toHaveLength(4);
    for (const image of images) expect(image.source.data.length).toBeLessThanOrEqual(5_242_880);
    expect(images[1].source.media_type).toBe("image/webp");
    expect(images[0].source.data).toBe(small.toString("base64"));
    for (const [index, ratio] of [1.5, 1.5, 10].entries()) {
      const { data, media_type } = images[index + 1].source;
      const bytes = Buffer.from(data, "base64");
      expect(bytes.length).toBeLessThanOrEqual(5_000_000);
      const { width, height, format } = await new Bun.Image(bytes).metadata();
      expect(media_type).toBe("image/" + format);
      expect(Math.max(width, height)).toBeLessThanOrEqual(8000);
      expect(width / height).toBeCloseTo(ratio, 1);
    }
    await prepared.cleanup();
  });

  test("forwards a truncated PNG unchanged and logs one warning", async () => {
    const data = "iVBORw0KGgoAAAANSUhEUg==";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prepared = await prepareClaudePrompt({
        model: "sonnet",
        input: [{
          role: "user",
          content: [{ type: "input_image", image_url: "data:image/png;base64," + data }],
        }],
      });
      expect(prepared.content).toContainEqual({
        type: "image",
        source: { type: "base64", media_type: "image/png", data },
      });
      expect(warning).toHaveBeenCalledTimes(1);
      await prepared.cleanup();
    } finally {
      warning.mockRestore();
    }
  });

  test("passes computer screenshots as image blocks without native Read", async () => {
    const prepared = await prepareClaudePrompt({
      model: "sonnet",
      input: [
        {
          type: "computer_call_output",
          call_id: "call_browser_1",
          output: {
            type: "computer_screenshot",
            image_url: "data:image/png;base64,aGVsbG8=",
          },
        },
      ],
    });
    expect(prepared.content).toContainEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
    });
    expect(prepared.prompt).not.toContain("Read tool");
    expect(prepared.prompt).not.toContain("aGVsbG8=");
    await prepared.cleanup();
  });

  test("attaches function-output images as image blocks, not base64 text", async () => {
    const image = "data:image/png;base64," + "A".repeat(400_000);
    const prepared = await prepareClaudePrompt({
      model: "sonnet",
      input: [
        {
          type: "function_call_output",
          call_id: "call_view_1",
          output: [
            { type: "input_text", text: "screenshot of the page" },
            { type: "input_image", image_url: image, detail: "high" },
          ],
        },
      ],
    });
    expect(prepared.prompt).toContain("screenshot of the page");
    expect(prepared.prompt).toContain("[Image attached to this message.]");
    expect(prepared.prompt).not.toContain("AAAA");
    expect(prepared.prompt.length).toBeLessThan(1_000);
    expect(prepared.content).toContainEqual({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: "A".repeat(400_000),
      },
    });
    await prepared.cleanup();
  });

  test("rejects malformed requests", () => {
    expect(() => validateRequest({ input: "hello" })).toThrow(
      "model is required",
    );
  });

  test("sends a live worker only the unseen items", () => {
    const request = {
      model: "sonnet",
      instructions: "original instructions",
      tools: [{ type: "function", name: "shell" }],
      input: [{ role: "user", content: "run it" }],
    };
    const delta = [{ role: "user", content: "summarize" }];
    expect(deltaRequest(request, delta)).toEqual({
      ...request,
      instructions: undefined,
      tools: [],
      input: delta,
    });
  });
});

test("tool ordering and object key ordering do not perturb the cache prefix", () => {
  const a = {
    type: "function",
    name: "a",
    parameters: { type: "object", properties: { x: { type: "string" } } },
  };
  const b = { type: "function", name: "b" };
  const request = {
    model: "claude-opus-5-5",
    instructions: "stable",
    input: "changing input",
    tools: [b, a],
  };
  expect(requestToPrompt(request)).toBe(
    requestToPrompt({ ...request, tools: [a, b] }),
  );
  expect(outputSchema([a, b])).toEqual(outputSchema([b, a]));
  expect(requestToPrompt(request).indexOf("<available_tools>")).toBeLessThan(
    requestToPrompt(request).indexOf("changing input"),
  );
});

describe("remote compaction", () => {
  const trigger = {
    model: "claude-opus-5-5",
    input: [{ role: "user", content: "work so far" }, { type: "compaction_trigger" }],
  };

  test("a trailing compaction_trigger asks Claude for Codex's handoff summary", () => {
    expect(isCompactionRequest(trigger)).toBe(true);
    expect(isCompactionRequest({ ...trigger, input: [...trigger.input].reverse() })).toBe(false);
    expect(requestToPrompt(trigger)).toContain("CONTEXT CHECKPOINT COMPACTION");
    expect(requestToPrompt(trigger)).toContain("leave tool_calls empty");
  });

  test("the proxy's own compaction item expands to the summary Codex would keep", () => {
    const prompt = requestToPrompt({
      model: "claude-opus-5-5",
      input: [
        { type: "compaction", encrypted_content: encodeCompaction("summary: Ω done") },
        { role: "user", content: "continue" },
      ],
    });
    expect(prompt).toContain(`<user>\n${SUMMARY_PREFIX}\nsummary: Ω done\n</user>`);
    expect(prompt).not.toContain("claude-codex-proxy.compaction");
  });

  test("rejects a compaction item another provider encrypted", () => {
    const foreign = {
      model: "claude-opus-5-5",
      input: [{ type: "compaction", encrypted_content: "gAAAAopaque" }],
    };
    expect(() => validateCompactionItems(foreign)).toThrow(/^Unsupported Claude input/);
    expect(() => requestToPrompt(foreign)).toThrow(/another provider wrote/);
  });
});
