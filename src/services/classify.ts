import type { Env, ProviderConfig, MailCategory } from "../types";
import { MAIL_CATEGORIES } from "../types";
import { decodeMimeHeader, extractMailBodies, getTopHeader, stripHtmlTags } from "./mime";

/*
 * 两条提取路径, 都经由 callProvider():
 * - LLM (openai / responses / anthropic): 一个 prompt, 模型直接返回 JSON。
 * - decision (System One API, 如 Workers AI 的 Clef): 模型不生成文本, 只对
 *   预先给定的答案空间打概率。验证码/链接由 extractCandidates() 用正则枚举,
 *   模型在候选里做选择; title / topic 取自 From / Subject 头。
 */

export interface ExtractedMail {
  codeExist: 0 | 1;
  title?: string;
  code?: string;
  topic?: string;
  category?: MailCategory;
}

export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };

export interface DecisionRequest {
  state: unknown;
  questions: Record<string, DecisionQuestion>;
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

// input: LLM 格式传 prompt 字符串; decision 格式传 DecisionRequest。
// 返回值统一是文本: LLM 的回答, 或 decision 响应体 ({ answers, ... }) 的 JSON 串。
export async function callProvider(
  config: ProviderConfig,
  input: string | DecisionRequest,
): Promise<string | null> {
  const base = normaliseBaseUrl(config.baseUrl);
  let endpoint: string;
  let body: unknown;
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  if ((config.format === "decision") !== (typeof input !== "string")) {
    console.error(`[callProvider:${config.format}] input type does not match format`);
    return null;
  }
  const prompt = typeof input === "string" ? input : "";

  if (config.format === "decision") {
    // Workers AI: AI_BASE_URL = https://api.cloudflare.com/client/v4/accounts/<id>/ai/run,
    // AI_MODEL = @cf/cloudflare/clef-flash → POST <base>/@cf/cloudflare/clef-flash,
    // body.model 是短名 ("clef-flash")。其它 System One 端点: 模型名不带 @ 时直接 POST base。
    const { state, questions } = input as DecisionRequest;
    endpoint = config.model.startsWith("@") ? `${base}/${config.model}` : base;
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    body = { model: config.model.split("/").pop(), state, questions };
  } else if (config.format === "openai") {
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
  } else if (config.format === "responses") {
    endpoint = `${base}/v1/responses`;
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    body = {
      model: config.model,
      input: [{ role: "user", content: prompt }],
      text: { format: { type: "json_object" } },
    };
  } else {
    endpoint = `${base}/v1/messages`;
    headers["x-api-key"] = config.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    body = {
      model: config.model,
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }],
    };
  }

  let response: Response;
  try {
    response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
  } catch (err) {
    console.error(`[callProvider:${config.format}] fetch error:`, err);
    return null;
  }

  if (!response.ok) {
    console.error(`[callProvider:${config.format}] HTTP ${response.status} ${response.statusText}`);
    return null;
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    console.error(`[callProvider:${config.format}] failed to parse JSON response`);
    return null;
  }

  if (config.format === "decision") {
    // Cloudflare REST 把结果包在 { result, success } 里; binding / 网关直接返回结果
    const result = (payload as any)?.result ?? payload;
    return result?.answers && typeof result.answers === "object" ? JSON.stringify(result) : null;
  }

  if (config.format === "openai") {
    const content = (payload as any)?.choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const part = content.find((p: any) => p?.type === "text" && typeof p.text === "string");
      return part?.text ?? null;
    }
    return null;
  }

  if (config.format === "responses") {
    const text =
      (payload as any)?.output?.[0]?.content?.[0]?.text ?? (payload as any)?.output?.[0]?.text;
    return typeof text === "string" ? text : null;
  }

  const text = (payload as any)?.content?.[0]?.text;
  return typeof text === "string" ? text : null;
}

export function mailContent(rawEmail: string): string {
  const { textBody, htmlBody } = extractMailBodies(rawEmail);
  return textBody ?? (htmlBody ? stripHtmlTags(htmlBody) : rawEmail);
}

export function buildPrompt(rawEmail: string): string {
  const emailContent = mailContent(rawEmail);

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
- "other": anything else that still contains a code or link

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

If there is no code, clickable link, or this is an advertisement email, return:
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

// ---------------------------------------------------------------------------
// Decision model 路径
// ---------------------------------------------------------------------------

export interface Candidate {
  value: string;
  context: string;
}

export interface MailCandidates {
  codes: Candidate[];
  links: Candidate[];
}

const MAX_CODE_CANDIDATES = 30;
const MAX_LINK_CANDIDATES = 24;
const MAX_STATE_BODY_CHARS = 12_000;
const URL_RE = /https?:\/\/[^\s<>"'\[\]()]+/gi;
// 大写字母数字 token, 可带一个连字符 (G-123456, ABC-123)。小写混合码只走关键词模式。
const TOKEN_RE = /(?<![A-Za-z0-9-])[A-Z0-9]+(?:-[A-Z0-9]+)?(?![A-Za-z0-9-])/g;
const GROUPED_DIGITS_RE = /(?<![A-Za-z0-9-])\d{3}[ -]\d{3,4}(?![A-Za-z0-9-])/g;
// "code: xxx" / "验证码为 xxx" / "password is xxx" —— 关键词后紧跟的 token (含临时密码,
// 可带符号)。token 限定为 ASCII 可打印字符, 否则会吞掉紧跟其后的中文。
const KEYWORD_RE =
  /(?:code|password|passcode|pin|otp|验证码|驗證碼|校验码|校驗碼|动态码|密码|密碼|コード|パスワード|인증번호|비밀번호)\s*(?:is|are|为|為|是)?\s*([:：])?\s*([\x21-\x7E]{4,64})/gi;
// 任意位置的 ASCII token, 用来找不带标签的密码样字符串
const ASCII_TOKEN_RE = /(?<![\x21-\x7E])[\x21-\x7E]{6,32}(?![\x21-\x7E])/g;

// 去掉 token 两侧的引号/括号/句读, 返回剩余部分和左侧被去掉的长度
function trimToken(raw: string): { token: string; offset: number } {
  const offset = raw.length - raw.replace(/^[("'\[<«“]+/, "").length;
  return { token: raw.slice(offset).replace(/[.,;:!?)"'\]>»”]+$/, ""), offset };
}

// 大小写+数字混合, 或带符号且含字母和数字: 像随机密码而不像普通单词。
// 排除邮箱、路径、域名/版本号这类常见的非密码 token。
function isPasswordLikeToken(token: string): boolean {
  if (token.length < 6 || /[@/\\]|\.[A-Za-z]|\d\.\d/.test(token)) return false;
  const lower = /[a-z]/.test(token);
  const upper = /[A-Z]/.test(token);
  const digit = /\d/.test(token);
  const symbol = /[^A-Za-z0-9]/.test(token);
  return digit && lower && (upper || symbol);
}

function snippet(text: string, start: number, end: number, before: number, after: number): string {
  return text
    .slice(Math.max(0, start - before), Math.min(text.length, end + after))
    .replace(/\s+/g, " ")
    .trim();
}

function isCodeLikeToken(token: string): boolean {
  if (token.length < 4 || token.length > 16 || !/\d/.test(token)) return false;
  const digitsOnly = /^[\d-]+$/.test(token);
  return digitsOnly ? /^\d{4,8}$/.test(token) : true;
}

export function extractCandidates(content: string): MailCandidates {
  const links: Candidate[] = [];
  const seenLinks = new Set<string>();
  for (const match of content.matchAll(URL_RE)) {
    const url = match[0].replace(/[.,;:!?。，；]+$/, "");
    if (seenLinks.has(url) || /\.(png|jpe?g|gif|webp|svg|ico|css)(\?|$)/i.test(url)) continue;
    seenLinks.add(url);
    // stripHtmlTags 把 <a> 输出成 "label [url]", 所以链接文字在 URL 前面
    links.push({ value: url, context: snippet(content, match.index, match.index, 80, 0) });
    if (links.length >= MAX_LINK_CANDIDATES) break;
  }

  // URL 里的数字不是验证码; 等长空白替换以保持下标
  const text = content.replace(URL_RE, (url) => " ".repeat(url.length));
  const found: Array<{ index: number; value: string }> = [];
  for (const match of text.matchAll(KEYWORD_RE)) {
    const { token, offset } = trimToken(match[2]);
    // 有数字、全大写短码, 或者关键词后有明确的冒号 ("password: correcthorse")
    const accepted =
      /\d/.test(token) || /^[A-Z]{4,10}$/.test(token) || (match[1] !== undefined && token.length >= 6);
    if (token.length >= 4 && accepted) {
      found.push({ index: match.index + match[0].length - match[2].length + offset, value: token });
    }
  }
  for (const match of text.matchAll(ASCII_TOKEN_RE)) {
    const { token, offset } = trimToken(match[0]);
    if (isPasswordLikeToken(token)) found.push({ index: match.index + offset, value: token });
  }
  for (const match of text.matchAll(GROUPED_DIGITS_RE)) {
    found.push({ index: match.index, value: match[0] });
  }
  for (const match of text.matchAll(TOKEN_RE)) {
    if (isCodeLikeToken(match[0])) found.push({ index: match.index, value: match[0] });
  }
  found.sort((a, b) => a.index - b.index);

  const codes: Candidate[] = [];
  const seenCodes = new Set<string>();
  for (const { index, value } of found) {
    if (seenCodes.has(value)) continue;
    seenCodes.add(value);
    codes.push({ value, context: snippet(text, index, index + value.length, 50, 50) });
    if (codes.length >= MAX_CODE_CANDIDATES) break;
  }

  return { codes, links };
}

export function mailMeta(rawEmail: string): { from: string; org: string; subject: string } {
  const from = decodeMimeHeader(getTopHeader(rawEmail, "From")) ?? "";
  const subject = decodeMimeHeader(getTopHeader(rawEmail, "Subject")) ?? "";
  const displayName = from.match(/^\s*"?([^"<]*?)"?\s*</)?.[1]?.trim();
  const domain = from.match(/@([A-Za-z0-9.-]+)/)?.[1];
  return { from, org: displayName || domain || "Unknown Organization", subject };
}

const CATEGORY_CRITERIA: Record<MailCategory, string> = {
  login_code:
    "a one-time code or link used to LOG IN to an existing account (2FA, OTP, magic link)",
  registration: "verifying a NEW account signup (confirm email, activation link)",
  password_reset: "resetting or changing a password",
  account_security:
    "account security notices (email/phone change confirmation, new device login alert, account recovery)",
  payment: "billing, receipts, payment confirmations",
  other: "anything else that still contains a code or link",
};

export function buildDecisionRequest(
  rawEmail: string,
  candidates: MailCandidates = extractCandidates(mailContent(rawEmail)),
): DecisionRequest {
  const { from, subject } = mailMeta(rawEmail);
  const questions: Record<string, DecisionQuestion> = {
    has_code: {
      type: "noul",
      instructions:
        "Does this email give the recipient a verification code, one-time password, temporary password, or a link they are expected to use for an account, sign-in, security or payment action?",
      criteria: {
        true: "The email contains such a code, password or action link.",
        false:
          "There is no code and no action link, or the email is an advertisement, newsletter or promotion.",
      },
    },
    category: {
      type: "choice",
      instructions: "What is the purpose of this email?",
      criteria: CATEGORY_CRITERIA,
    },
  };

  if (candidates.codes.length > 0) {
    const criteria: Record<string, string> = {
      none: "The email has no code or password; none of the other options is one.",
    };
    candidates.codes.forEach((c, i) => {
      criteria[`c${i + 1}`] = `"${c.value}", appearing in: "${c.context}"`;
    });
    questions.code = {
      type: "choice",
      instructions:
        "Which of these strings is the verification code, one-time password or temporary password the email asks the recipient to use?",
      criteria,
    };
  }

  if (candidates.links.length > 0) {
    const criteria: Record<string, string> = {
      none: "The action is completed by typing a code, or none of these links is the action link (only footer, help, unsubscribe, social or tracking links).",
    };
    candidates.links.forEach((l, i) => {
      criteria[`l${i + 1}`] = `${l.value.slice(0, 300)}${l.context ? ` (link text: "${l.context}")` : ""}`;
    });
    questions.link = {
      type: "choice",
      instructions:
        "Which link is the one the recipient must open to complete the email's main action (verify, confirm, sign in, reset password, review activity, view receipt)?",
      criteria,
    };
  }

  return {
    state: { from, subject, body: mailContent(rawEmail).slice(0, MAX_STATE_BODY_CHARS) },
    questions,
  };
}

interface ChoiceAnswer {
  choice?: unknown;
  probabilities?: Record<string, unknown>;
}

function pickCandidate(
  answer: ChoiceAnswer | undefined,
  prefix: string,
  list: Candidate[],
  allowNoneOverride: boolean,
): { value: string; probability: number } | null {
  if (!answer) return null;
  const lookup = (id: unknown): string | undefined =>
    typeof id === "string" && id.startsWith(prefix) ? list[Number(id.slice(1)) - 1]?.value : undefined;
  const probabilityOf = (id: string): number => {
    const p = answer.probabilities?.[id];
    return typeof p === "number" ? p : 0;
  };

  const chosen = lookup(answer.choice);
  if (chosen) return { value: chosen, probability: probabilityOf(answer.choice as string) };
  if (!allowNoneOverride) return null;

  // 模型选了 none: 取概率最高的非 none 候选作为备选
  let best: { value: string; probability: number } | null = null;
  for (const id of Object.keys(answer.probabilities ?? {})) {
    const value = lookup(id);
    if (value && (!best || probabilityOf(id) > best.probability)) {
      best = { value, probability: probabilityOf(id) };
    }
  }
  return best;
}

export function interpretDecision(
  answers: Record<string, any>,
  candidates: MailCandidates,
  meta: { org: string; subject: string },
): ExtractedMail | null {
  const hasCode = answers?.has_code?.noul;
  if (typeof hasCode !== "number") return null;
  if (hasCode < 0.5) return { codeExist: 0 };

  let code = pickCandidate(answers.code, "c", candidates.codes, false);
  let link = pickCandidate(answers.link, "l", candidates.links, false);
  if (!code && !link) {
    // has_code 说有, 两个选择题却都答 none: 相信 has_code, 取概率最高的那个候选
    code = pickCandidate(answers.code, "c", candidates.codes, true);
    link = pickCandidate(answers.link, "l", candidates.links, true);
    if (code && link) {
      if (code.probability >= link.probability) link = null;
      else code = null;
    }
  }
  if (!code && !link) return { codeExist: 0 };

  const category = coerceCategory(answers.category?.choice);
  return {
    codeExist: 1,
    title: meta.org,
    code: [code?.value, link?.value].filter(Boolean).join(", "),
    topic: meta.subject.slice(0, 120) || category.replace("_", " "),
    category,
  };
}

async function classifyWithDecisionModel(
  config: ProviderConfig,
  rawEmail: string,
): Promise<ExtractedMail | null> {
  const candidates = extractCandidates(mailContent(rawEmail));
  // 没有任何候选就没有可提取的东西, 不必花一次调用
  if (candidates.codes.length === 0 && candidates.links.length === 0) return { codeExist: 0 };

  const text = await callProvider(config, buildDecisionRequest(rawEmail, candidates));
  const parsed = text ? extractJsonFromText(text) : null;
  if (!parsed) return null;
  return interpretDecision(parsed.answers as Record<string, any>, candidates, mailMeta(rawEmail));
}

// 用一个 provider 跑一次完整提取。null = 调用/解析失败 (调用方可重试或走备用)。
export async function classifyWithProvider(
  config: ProviderConfig,
  rawEmail: string,
): Promise<ExtractedMail | null> {
  if (config.format === "decision") return classifyWithDecisionModel(config, rawEmail);

  const text = await callProvider(config, buildPrompt(rawEmail));
  const parsed = text ? extractJsonFromText(text) : null;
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

export async function extractMailInfo(env: Env, rawEmail: string): Promise<ExtractedMail | null> {
  const primary: ProviderConfig = {
    baseUrl: env.AI_BASE_URL,
    apiKey: env.AI_API_KEY,
    format: env.AI_API_FORMAT ?? "openai",
    model: env.AI_MODEL,
  };

  const fallback: ProviderConfig | null =
    env.AI_FALLBACK_BASE_URL && env.AI_FALLBACK_API_KEY && env.AI_FALLBACK_MODEL
      ? {
          baseUrl: env.AI_FALLBACK_BASE_URL,
          apiKey: env.AI_FALLBACK_API_KEY,
          format: env.AI_FALLBACK_API_FORMAT ?? "openai",
          model: env.AI_FALLBACK_MODEL,
        }
      : null;

  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const result = await classifyWithProvider(primary, rawEmail);
    if (result) return result;
  }

  return fallback ? classifyWithProvider(fallback, rawEmail) : null;
}
