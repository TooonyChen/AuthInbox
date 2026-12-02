import type { Env, ProviderConfig, MailCategory, ThinkingEffort } from "../types";
import { MAIL_CATEGORIES, THINKING_EFFORTS } from "../types";
import { extractMailBodies, stripHtmlTags } from "./mime";

/*
 * callProvider / extractJsonFromText 从旧 index.ts 原样迁移,
 * 变化只有一处: prompt 增加 category 字段, extractMailInfo 返回强类型结果。
 */

export interface ExtractedMail {
  codeExist: 0 | 1;
  title?: string;
  code?: string;
  topic?: string;
  category?: MailCategory;
}

export function extractJsonFromText(rawText: string): Record<string, unknown> | null {
  let candidate = rawText.trim();
  const jsonMatch = candidate.match(/```json\s*([\s\S]*?)\s*```/);
  if (jsonMatch && jsonMatch[1]) {
    candidate = jsonMatch[1].trim();
  }
  try {
    return JSON.parse(candidate);
  } catch (parseError) {
    console.error("JSON parsing error:", parseError);
    return null;
  }
}

function normaliseBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

// Anthropic: 关闭思考时输出只有一小段 JSON; 开启思考时思考 token 也计入 max_tokens, 需要留足空间。
const ANTHROPIC_MAX_TOKENS = 1024;
const ANTHROPIC_THINKING_MAX_TOKENS = 8192;

// AI_THINKING_EFFORT 解析: 未填 / 空字符串 = off; 不认识的值也按 off 处理并打 warning。
export function parseThinkingEffort(value: string | undefined, varName = "AI_THINKING_EFFORT"): ThinkingEffort {
  const normalised = (value ?? "").trim().toLowerCase();
  if (!normalised) return "off";
  if ((THINKING_EFFORTS as readonly string[]).includes(normalised)) return normalised as ThinkingEffort;
  console.warn(`[classify] invalid ${varName}="${value}", expected one of ${THINKING_EFFORTS.join(" | ")}; using "off"`);
  return "off";
}

// 从各格式的响应里取出模型的文本输出。
// 开启思考 / 推理后, 文本前面会有 thinking (Anthropic) 或 reasoning (Responses) 块, 不能只看第 0 个。
function extractResponseText(format: ProviderConfig["format"], payload: any): unknown {
  if (format === "openai") {
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.find((p: any) => p?.type === "text" && typeof p.text === "string")?.text ?? null;
    }
    return null;
  }

  if (format === "responses") {
    if (typeof payload?.output_text === "string") return payload.output_text;
    const output: any[] = Array.isArray(payload?.output) ? payload.output : [];
    for (const item of output) {
      if (item?.type !== "message" || !Array.isArray(item.content)) continue;
      const part = item.content.find((p: any) => p?.type === "output_text" && typeof p.text === "string");
      if (part) return part.text;
    }
    // 兼容只返回简化结构的 Responses 兼容实现
    return output[0]?.content?.[0]?.text ?? output[0]?.text ?? null;
  }

  const blocks: any[] = Array.isArray(payload?.content) ? payload.content : [];
  const texts = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string);
  return texts.length ? texts.join("") : null;
}

// 取不到文本时给 status_detail 留点线索 (stop_reason / 返回了哪些块)
function describeEmptyResponse(format: ProviderConfig["format"], payload: any): string {
  if (format === "anthropic") {
    const types = Array.isArray(payload?.content) ? payload.content.map((b: any) => b?.type).join(",") : "none";
    return `stop_reason=${payload?.stop_reason ?? "?"}, blocks=[${types}]`;
  }
  if (format === "responses") {
    const types = Array.isArray(payload?.output) ? payload.output.map((o: any) => o?.type).join(",") : "none";
    return `status=${payload?.status ?? "?"}, output=[${types}]`;
  }
  return `finish_reason=${payload?.choices?.[0]?.finish_reason ?? "?"}`;
}

// onError: 可选, 把失败原因交给调用方 (handler 用它写 raw_mails.status_detail)
export async function callProvider(
  config: ProviderConfig,
  prompt: string,
  onError?: (message: string) => void,
): Promise<string | null> {
  const fail = (message: string): null => {
    console.error(`[callProvider:${config.format}] ${message}`);
    onError?.(`${config.model}: ${message}`);
    return null;
  };

  const base = normaliseBaseUrl(config.baseUrl);
  const effort: ThinkingEffort = config.thinkingEffort ?? "off";
  let endpoint: string;
  let body: Record<string, unknown>;
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  if (config.format === "openai") {
    endpoint = `${base}/v1/chat/completions`;
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    body = {
      model: config.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You return only valid JSON that matches the requested schema." },
        { role: "user", content: prompt },
      ],
    };
    // off 时不发推理参数: 很多 OpenAI 兼容模型不认识 reasoning_effort, 发了会 400
    if (effort !== "off") body.reasoning_effort = effort;
  } else if (config.format === "responses") {
    endpoint = `${base}/v1/responses`;
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    body = {
      model: config.model,
      input: [{ role: "user", content: prompt }],
      text: { format: { type: "json_object" } },
    };
    if (effort !== "off") body.reasoning = { effort };
  } else {
    endpoint = `${base}/v1/messages`;
    headers["x-api-key"] = config.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    body =
      effort === "off"
        ? {
            model: config.model,
            max_tokens: ANTHROPIC_MAX_TOKENS,
            // 新模型 (如 Haiku 5.5) 默认会思考, 必须显式关闭
            thinking: { type: "disabled" },
            messages: [{ role: "user", content: prompt }],
          }
        : {
            model: config.model,
            max_tokens: ANTHROPIC_THINKING_MAX_TOKENS,
            thinking: { type: "adaptive" },
            output_config: { effort },
            messages: [{ role: "user", content: prompt }],
          };
  }

  let response: Response;
  try {
    response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
  } catch (err) {
    return fail(`fetch error: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!response.ok) {
    let snippet = "";
    try {
      snippet = (await response.text()).slice(0, 300);
    } catch {
      // ignore
    }
    return fail(`HTTP ${response.status} ${response.statusText}${snippet ? ` - ${snippet}` : ""}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return fail("failed to parse JSON response");
  }

  const text = extractResponseText(config.format, payload);
  return typeof text === "string" && text.trim()
    ? text
    : fail(`response has no text content (${describeEmptyResponse(config.format, payload)})`);
}

export function buildPrompt(rawEmail: string): string {
  const { textBody, htmlBody } = extractMailBodies(rawEmail);
  const emailContent = textBody ?? (htmlBody ? stripHtmlTags(htmlBody) : rawEmail);

  return `
Email content: ${emailContent}

Please read the email and extract the following information:
1. Code/Link/Password from the email (if available).
2. Organization name (title) from which the email is sent.
3. A brief summary of the email's topic (e.g., 'line register verification').
4. A category classifying the email's purpose.

"category" MUST be exactly one of:
- "login_code": a one-time code or link used to LOG IN to an existing account (2FA, OTP, magic link)
- "registration": verifying a NEW account signup (confirm email, activation link)
- "password_reset": resetting or changing a password
- "account_security": account security notices (email/phone change confirmation, new device login alert, account recovery)
- "payment": billing, receipts, payment confirmations
- "other": any other transactional email whose code or link the recipient needs to complete an action (invitation to accept, file-share access, order pickup code)

Please provide the following information in JSON format:
{
  "title": "The organization or company that sent the email (e.g., 'Netflix')",
  "code": "The extracted verification code, link, or password (e.g., '123456' or 'https://example.com/verify?code=123456')",
  "topic": "A brief summary of the email's topic (e.g., 'line register verification')",
  "category": "login_code",
  "codeExist": 1
}

If both a code and a link are present, include both in the 'code' field like this:
"code": "code, link"

Set "codeExist" to 1 ONLY when the main purpose of the email is to deliver a code, link, or password that the recipient needs in order to complete a specific account action (log in, verify, sign up, reset, confirm a change, pay, accept an invitation). Judge by the purpose of the email, never by whether it merely contains a link: almost every email has buttons, footer links, and an unsubscribe link, and those do not count.

Return "codeExist": 0 for engagement, marketing, and notification emails, even when they contain a prominent button or link. Examples:
- practice / streak / "come back" / "we miss you" reminders from apps (e.g. a language-learning app warning that a streak is about to end)
- newsletters, digests, weekly summaries, product updates, feature announcements, tips
- promotions, discounts, coupons, sales, referral and upgrade offers (a coupon or promo code is NOT a verification code)
- social notifications (new follower, friend activity, likes, comments, mentions)
- surveys, feedback requests, event invitations, webinars
- "open the app" / "view in browser" / "learn more" / "get started" links

If there is no code or action link, or the email is one of the kinds above, return exactly:
{
  "codeExist": 0
}
`;
}

export function coerceCategory(value: unknown): MailCategory {
  if (typeof value === "string" && (MAIL_CATEGORIES as readonly string[]).includes(value)) {
    return value as MailCategory;
  }
  // 分类器输出不合法时落到 other, 不落到敏感类, 也不落到 login_code
  return "other";
}

// errors: 可选, 收集每次失败的原因 (返回 null 时调用方据此展示失败详情)
export async function extractMailInfo(
  env: Env,
  rawEmail: string,
  errors?: string[],
): Promise<ExtractedMail | null> {
  const onError = errors ? (message: string) => errors.push(message) : undefined;

  const primary: ProviderConfig = {
    baseUrl: env.AI_BASE_URL,
    apiKey: env.AI_API_KEY,
    format: env.AI_API_FORMAT ?? "openai",
    model: env.AI_MODEL,
    thinkingEffort: parseThinkingEffort(env.AI_THINKING_EFFORT),
  };

  const fallback: ProviderConfig | null =
    env.AI_FALLBACK_BASE_URL && env.AI_FALLBACK_API_KEY && env.AI_FALLBACK_MODEL
      ? {
          baseUrl: env.AI_FALLBACK_BASE_URL,
          apiKey: env.AI_FALLBACK_API_KEY,
          format: env.AI_FALLBACK_API_FORMAT ?? "openai",
          model: env.AI_FALLBACK_MODEL,
          thinkingEffort: parseThinkingEffort(env.AI_FALLBACK_THINKING_EFFORT, "AI_FALLBACK_THINKING_EFFORT"),
        }
      : null;

  const prompt = buildPrompt(rawEmail);
  const maxRetries = 3;
  let parsed: Record<string, unknown> | null = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const text = await callProvider(primary, prompt, onError);
    if (text) {
      parsed = extractJsonFromText(text);
      if (parsed) break;
      onError?.(`${primary.model}: response is not valid JSON: ${text.slice(0, 200)}`);
    }
  }

  if (!parsed && fallback) {
    const text = await callProvider(fallback, prompt, onError);
    if (text) {
      parsed = extractJsonFromText(text);
      if (!parsed) onError?.(`${fallback.model}: response is not valid JSON: ${text.slice(0, 200)}`);
    }
  }

  if (!parsed) return null;

  if (parsed.codeExist !== 1) return { codeExist: 0 };

  return {
    codeExist: 1,
    title: typeof parsed.title === "string" ? parsed.title : "Unknown Organization",
    code: typeof parsed.code === "string" ? parsed.code : "No Code Found",
    topic: typeof parsed.topic === "string" ? parsed.topic : "No Topic Found",
    category: coerceCategory(parsed.category),
  };
}
