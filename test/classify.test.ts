import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderConfig } from "../src/types";
import {
  buildDecisionRequest,
  callProvider,
  classifyWithProvider,
  extractCandidates,
  interpretDecision,
  mailMeta,
} from "../src/services/classify";

const config: ProviderConfig = {
  baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/",
  apiKey: "token",
  format: "decision",
  model: "@cf/cloudflare/clef-flash",
};

const codeMail = [
  'From: "Example Cloud" <no-reply@example.com>',
  "Subject: =?UTF-8?B?5L2g55qE6aqM6K+B56CB?=",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hi, your verification code is 596352. It expires in 10 minutes.",
  "Need help? https://example.com/help",
  "© 2026 Example Cloud",
].join("\r\n");

function mockFetch(payload: unknown, status = 200) {
  const fn = vi.fn(async () => new Response(JSON.stringify(payload), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("extractCandidates", () => {
  it("finds numeric codes and links, ignoring digits inside URLs", () => {
    const { codes, links } = extractCandidates(
      "Your code is 596352. Or open https://example.com/verify?token=998877 now.",
    );
    expect(codes.map((c) => c.value)).toEqual(["596352"]);
    expect(links.map((l) => l.value)).toEqual(["https://example.com/verify?token=998877"]);
  });

  it("finds codes next to CJK text, grouped digits, prefixed and mixed codes", () => {
    const values = (text: string) => extractCandidates(text).codes.map((c) => c.value);
    expect(values("您的验证码668445，5分钟内有效")).toContain("668445");
    expect(values("Enter 123 456 to continue")).toContain("123 456");
    expect(values("G-482913 is your Google verification code")).toContain("G-482913");
    expect(values("Use X7K9Q2 to sign in")).toContain("X7K9Q2");
    expect(values("Your temporary password: hunter2abc")).toContain("hunter2abc");
  });

  it("finds passwords with symbols, mixed case, or only a label to go by", () => {
    const values = (text: string) => extractCandidates(text).codes.map((c) => c.value);
    expect(values("Your new password is Xy#9kL!2. Please change it.")).toContain("Xy#9kL!2");
    expect(values("Sign in with the following: aB3dE9fG")).toContain("aB3dE9fG");
    expect(values("Temporary password: correcthorse")).toContain("correcthorse");
    expect(values("您的临时密码是tmp-9f3k2x，请尽快修改")).toContain("tmp-9f3k2x");
    expect(values('Password: "s3cret!pw"')).toContain("s3cret!pw");
  });

  it("does not offer emails, paths, domains or versions as passwords", () => {
    const text = "Contact user1@example.com, see docs/v2Guide, visit app2.Example.com, version 1.2.3b.";
    expect(extractCandidates(text).codes).toEqual([]);
  });

  it("does not treat ordinary words as codes", () => {
    expect(extractCandidates("This code is valid for ten minutes. HTTP and HTML.").codes).toEqual([]);
  });

  it("keeps the link label as context and skips image URLs", () => {
    const { links } = extractCandidates(
      "Get Code [https://example.com/verify] logo https://cdn.example.com/logo.png",
    );
    expect(links).toHaveLength(1);
    expect(links[0].context).toContain("Get Code");
  });
});

describe("decision request", () => {
  it("reads sender and subject from the headers", () => {
    expect(mailMeta(codeMail)).toEqual({
      from: '"Example Cloud" <no-reply@example.com>',
      org: "Example Cloud",
      subject: "你的验证码",
    });
    expect(mailMeta("From: no-reply@example.com\r\n\r\nhi").org).toBe("example.com");
  });

  it("offers every candidate plus none as choice options", () => {
    const request = buildDecisionRequest(codeMail);
    const code = request.questions.code as { criteria: Record<string, string> };
    const link = request.questions.link as { criteria: Record<string, string> };
    expect(Object.keys(code.criteria)).toEqual(["none", "c1", "c2"]);
    expect(code.criteria.c1).toContain("596352");
    expect(Object.keys(link.criteria)).toEqual(["none", "l1"]);
    expect(Object.keys(request.questions.category as object)).toContain("criteria");
    expect((request.state as { subject: string }).subject).toBe("你的验证码");
  });
});

describe("interpretDecision", () => {
  const candidates = extractCandidates("code 596352 or https://example.com/verify");
  const meta = { org: "Example", subject: "Your code" };

  it("returns codeExist 0 when has_code is unlikely", () => {
    expect(interpretDecision({ has_code: { noul: 0.1 } }, candidates, meta)).toEqual({ codeExist: 0 });
  });

  it("maps chosen options back to candidate values", () => {
    const result = interpretDecision(
      {
        has_code: { noul: 0.97 },
        category: { choice: "login_code" },
        code: { choice: "c1" },
        link: { choice: "none" },
      },
      candidates,
      meta,
    );
    expect(result).toEqual({
      codeExist: 1,
      title: "Example",
      code: "596352",
      topic: "Your code",
      category: "login_code",
    });
  });

  it("joins code and link, and coerces unknown categories to other", () => {
    const result = interpretDecision(
      { has_code: { noul: 0.9 }, category: { choice: "legacy" }, code: { choice: "c1" }, link: { choice: "l1" } },
      candidates,
      meta,
    );
    expect(result?.code).toBe("596352, https://example.com/verify");
    expect(result?.category).toBe("other");
  });

  it("falls back to the most probable candidate when both choices are none", () => {
    const result = interpretDecision(
      {
        has_code: { noul: 0.8 },
        code: { choice: "none", probabilities: { none: 0.6, c1: 0.4 } },
        link: { choice: "none", probabilities: { none: 0.9, l1: 0.1 } },
      },
      candidates,
      meta,
    );
    expect(result?.code).toBe("596352");
  });

  it("treats a malformed answer as a provider failure", () => {
    expect(interpretDecision({}, candidates, meta)).toBeNull();
  });
});

describe("decision provider", () => {
  it("posts state and questions to the Workers AI run endpoint", async () => {
    const fetchMock = mockFetch({ success: true, result: { model: "clef-flash", answers: { q: { type: "noul", noul: 1 } } } });
    const text = await callProvider(config, { state: "s", questions: { q: { type: "noul", instructions: "?" } } });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-flash");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token");
    expect(JSON.parse(init.body as string)).toMatchObject({ model: "clef-flash", state: "s" });
    expect(JSON.parse(text!).answers.q.noul).toBe(1);
  });

  it("rejects a prompt string for the decision format without calling out", async () => {
    const fetchMock = mockFetch({});
    expect(await callProvider(config, "prompt")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("classifies a mail end to end", async () => {
    mockFetch({
      result: {
        answers: {
          has_code: { type: "noul", noul: 0.99 },
          category: { type: "choice", choice: "login_code" },
          code: { type: "choice", choice: "c1" },
          link: { type: "choice", choice: "none" },
        },
      },
    });
    expect(await classifyWithProvider(config, codeMail)).toEqual({
      codeExist: 1,
      title: "Example Cloud",
      code: "596352",
      topic: "你的验证码",
      category: "login_code",
    });
  });

  it("skips the call when the mail has nothing extractable", async () => {
    const fetchMock = mockFetch({});
    const mail = "From: a@example.com\r\nSubject: hi\r\n\r\nJust saying hello.";
    expect(await classifyWithProvider(config, mail)).toEqual({ codeExist: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns null on HTTP errors so the caller can retry or fall back", async () => {
    mockFetch({ success: false }, 500);
    expect(await classifyWithProvider(config, codeMail)).toBeNull();
  });
});
