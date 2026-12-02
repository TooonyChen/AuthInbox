import { afterEach, describe, expect, it, vi } from "vitest";
import { callProvider, extractMailInfo, parseThinkingEffort } from "../src/services/classify";
import type { Env, ProviderConfig } from "../src/types";

type Captured = { url: string; body: any; headers: Record<string, string> };

// 拦截 fetch, 记录请求并返回给定的响应 JSON
function mockFetch(payload: unknown): Captured[] {
  const calls: Captured[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body)),
      headers: init?.headers as Record<string, string>,
    });
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return calls;
}

const anthropic = (thinkingEffort?: ProviderConfig["thinkingEffort"]): ProviderConfig => ({
  baseUrl: "https://api.anthropic.com/",
  apiKey: "test-key",
  format: "anthropic",
  model: "claude-haiku-5-5",
  thinkingEffort,
});

const ANSWER = '{"codeExist":1,"title":"EA","code":"570878","topic":"EA verification","category":"registration"}';

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseThinkingEffort", () => {
  it("defaults to off when unset or empty", () => {
    expect(parseThinkingEffort(undefined)).toBe("off");
    expect(parseThinkingEffort("")).toBe("off");
    expect(parseThinkingEffort("  ")).toBe("off");
  });

  it("accepts known values case-insensitively", () => {
    expect(parseThinkingEffort("off")).toBe("off");
    expect(parseThinkingEffort(" High ")).toBe("high");
    expect(parseThinkingEffort("medium")).toBe("medium");
    expect(parseThinkingEffort("low")).toBe("low");
  });

  it("falls back to off for unknown values", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseThinkingEffort("turbo")).toBe("off");
  });
});

describe("callProvider: anthropic", () => {
  it("reads the text block that follows a thinking block", async () => {
    mockFetch({
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: ANSWER },
      ],
    });
    expect(await callProvider(anthropic("high"), "prompt")).toBe(ANSWER);
  });

  it("disables thinking explicitly when effort is off or unset", async () => {
    for (const effort of [undefined, "off"] as const) {
      const calls = mockFetch({ content: [{ type: "text", text: ANSWER }] });
      await callProvider(anthropic(effort), "prompt");
      expect(calls[0].url).toBe("https://api.anthropic.com/v1/messages");
      expect(calls[0].body.thinking).toEqual({ type: "disabled" });
      expect(calls[0].body.output_config).toBeUndefined();
      expect(calls[0].body.max_tokens).toBe(1024);
      vi.restoreAllMocks();
    }
  });

  it("sends adaptive thinking with the configured effort", async () => {
    const calls = mockFetch({ content: [{ type: "text", text: ANSWER }] });
    await callProvider(anthropic("medium"), "prompt");
    expect(calls[0].body.thinking).toEqual({ type: "adaptive" });
    expect(calls[0].body.output_config).toEqual({ effort: "medium" });
    expect(calls[0].body.max_tokens).toBeGreaterThan(1024);
  });

  it("reports stop_reason and block types when there is no text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockFetch({ stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "" }] });
    const errors: string[] = [];
    expect(await callProvider(anthropic("high"), "prompt", (m) => errors.push(m))).toBeNull();
    expect(errors[0]).toContain("stop_reason=max_tokens");
    expect(errors[0]).toContain("blocks=[thinking]");
  });
});

describe("callProvider: openai-compatible formats", () => {
  const openai: ProviderConfig = { baseUrl: "https://api.openai.com", apiKey: "k", format: "openai", model: "m" };
  const responses: ProviderConfig = { ...openai, format: "responses" };

  it("omits reasoning_effort when off, sends it otherwise", async () => {
    let calls = mockFetch({ choices: [{ message: { content: ANSWER } }] });
    expect(await callProvider(openai, "prompt")).toBe(ANSWER);
    expect(calls[0].body).not.toHaveProperty("reasoning_effort");
    vi.restoreAllMocks();

    calls = mockFetch({ choices: [{ message: { content: ANSWER } }] });
    await callProvider({ ...openai, thinkingEffort: "low" }, "prompt");
    expect(calls[0].body.reasoning_effort).toBe("low");
  });

  it("responses: skips reasoning items and sends reasoning.effort", async () => {
    const calls = mockFetch({
      status: "completed",
      output: [
        { type: "reasoning", summary: [] },
        { type: "message", content: [{ type: "output_text", text: ANSWER }] },
      ],
    });
    expect(await callProvider({ ...responses, thinkingEffort: "high" }, "prompt")).toBe(ANSWER);
    expect(calls[0].body.reasoning).toEqual({ effort: "high" });
  });

  it("responses: omits reasoning when off", async () => {
    const calls = mockFetch({ output: [{ type: "message", content: [{ type: "output_text", text: ANSWER }] }] });
    await callProvider(responses, "prompt");
    expect(calls[0].body).not.toHaveProperty("reasoning");
  });
});

describe("extractMailInfo", () => {
  const env = {
    AI_BASE_URL: "https://api.anthropic.com",
    AI_API_KEY: "test-key",
    AI_API_FORMAT: "anthropic",
    AI_MODEL: "claude-haiku-5-5",
  } as unknown as Env;
  const rawEmail = "Subject: Your EA verification code - 570878\r\nContent-Type: text/plain\r\n\r\nYour code is 570878";

  it("defaults to thinking off when AI_THINKING_EFFORT is not set", async () => {
    const calls = mockFetch({ content: [{ type: "text", text: ANSWER }] });
    const result = await extractMailInfo(env, rawEmail);
    expect(calls[0].body.thinking).toEqual({ type: "disabled" });
    expect(result).toMatchObject({ codeExist: 1, code: "570878", category: "registration" });
  });

  it("uses AI_THINKING_EFFORT when set", async () => {
    const calls = mockFetch({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: ANSWER }] });
    const result = await extractMailInfo({ ...env, AI_THINKING_EFFORT: "low" }, rawEmail);
    expect(calls[0].body.output_config).toEqual({ effort: "low" });
    expect(result).toMatchObject({ codeExist: 1, code: "570878" });
  });
});
