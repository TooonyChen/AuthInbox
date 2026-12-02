import { Hono } from "hono";
import type { AppEnv } from "../types";
import { runExtraction } from "../email/handler";
import { extractMailBodies } from "../services/mime";

/*
 * /api/admin/raw-mails — 只挂在 admin 路由下 (sessionAuth + requireAdmin 由 app.ts 统一设卡)。
 * raw_mails 是原始邮件, 按边界 7 仅 admin 可见; 普通用户的可见性仍只走 visibleMails()。
 * 用途: 查看被推广过滤 / LLM 判定无验证码 / LLM 调用失败的邮件, 并可手动重跑提取。
 */

const rawMails = new Hono<AppEnv>();

const STATUS_FILTERS = [
  "unextracted", // 默认: 除 extracted 以外的全部
  "all",
  "pending",
  "promotional",
  "no_code",
  "ai_failed",
  "error",
  "extracted",
  "unknown", // status 为 NULL 的迁移前历史数据
] as const;

type StatusFilter = (typeof STATUS_FILTERS)[number];

function statusClause(filter: StatusFilter): { sql: string; binds: unknown[] } {
  switch (filter) {
    case "all":
      return { sql: "1 = 1", binds: [] };
    case "unextracted":
      return { sql: "(r.status IS NULL OR r.status != 'extracted')", binds: [] };
    case "unknown":
      return { sql: "r.status IS NULL", binds: [] };
    default:
      return { sql: "r.status = ?", binds: [filter] };
  }
}

// code_mails 以 message_id 关联 raw_mails; message_id 为空的无法关联
const CODE_MAIL_ID_SQL = `(SELECT c.id FROM code_mails c
   WHERE r.message_id IS NOT NULL AND c.message_id = r.message_id LIMIT 1)`;

// GET /api/admin/raw-mails?page=1&pageSize=20&status=unextracted&q=netflix
rawMails.get("/", async (c) => {
  const page = Math.max(1, Number.parseInt(c.req.query("page") ?? "1", 10) || 1);
  const pageSize = Math.min(
    100,
    Math.max(1, Number.parseInt(c.req.query("pageSize") ?? "20", 10) || 20),
  );
  const statusParam = c.req.query("status") ?? "unextracted";
  const status: StatusFilter = (STATUS_FILTERS as readonly string[]).includes(statusParam)
    ? (statusParam as StatusFilter)
    : "unextracted";
  const q = c.req.query("q")?.trim();

  const where: string[] = [];
  const binds: unknown[] = [];

  const sc = statusClause(status);
  where.push(sc.sql);
  binds.push(...sc.binds);

  if (q) {
    where.push("(r.from_addr LIKE ? OR r.to_addr LIKE ? OR r.subject LIKE ?)");
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }

  const whereSql = where.join(" AND ");

  const [countRow, list, counts] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS total FROM raw_mails r WHERE ${whereSql}`)
      .bind(...binds)
      .first<{ total: number }>(),
    c.env.DB.prepare(
      `SELECT r.id, r.message_id AS messageId, r.from_addr AS fromAddr, r.to_addr AS toAddr,
              r.subject, r.created_at AS createdAt,
              COALESCE(r.status, 'unknown') AS status, r.status_detail AS statusDetail,
              ${CODE_MAIL_ID_SQL} AS codeMailId
       FROM raw_mails r
       WHERE ${whereSql}
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT ? OFFSET ?`,
    )
      .bind(...binds, pageSize, (page - 1) * pageSize)
      .all(),
    c.env.DB.prepare(
      "SELECT COALESCE(status, 'unknown') AS status, COUNT(*) AS n FROM raw_mails GROUP BY 1",
    ).all<{ status: string; n: number }>(),
  ]);

  const statusCounts: Record<string, number> = {};
  for (const row of counts.results ?? []) {
    statusCounts[row.status] = Number(row.n);
  }

  return c.json({
    page,
    pageSize,
    status,
    total: Number(countRow?.total ?? 0),
    statusCounts,
    items: list.results ?? [],
  });
});

interface RawMailRow {
  id: number;
  messageId: string | null;
  fromAddr: string | null;
  toAddr: string | null;
  subject: string | null;
  createdAt: string | null;
  status: string;
  statusDetail: string | null;
  codeMailId: number | null;
  raw: string | null;
}

async function loadRawMail(db: D1Database, id: number): Promise<RawMailRow | null> {
  return db
    .prepare(
      `SELECT r.id, r.message_id AS messageId, r.from_addr AS fromAddr, r.to_addr AS toAddr,
              r.subject, r.created_at AS createdAt,
              COALESCE(r.status, 'unknown') AS status, r.status_detail AS statusDetail,
              ${CODE_MAIL_ID_SQL} AS codeMailId,
              r.raw
       FROM raw_mails r WHERE r.id = ? LIMIT 1`,
    )
    .bind(id)
    .first<RawMailRow>();
}

// GET /api/admin/raw-mails/:id
rawMails.get("/:id{[0-9]+}", async (c) => {
  const row = await loadRawMail(c.env.DB, Number.parseInt(c.req.param("id"), 10));
  if (!row) return c.json({ error: "Mail not found" }, 404);

  const { textBody, htmlBody } = row.raw
    ? extractMailBodies(row.raw)
    : { textBody: null, htmlBody: null };

  return c.json({ ...row, textBody, htmlBody });
});

// POST /api/admin/raw-mails/:id/reprocess — 对单封邮件重新跑 LLM 提取
rawMails.post("/:id{[0-9]+}/reprocess", async (c) => {
  const row = await loadRawMail(c.env.DB, Number.parseInt(c.req.param("id"), 10));
  if (!row) return c.json({ error: "Mail not found" }, 404);
  if (!row.raw) return c.json({ error: "No raw email payload saved" }, 400);
  // message_id 为空时 codeMailId 查不到, 所以也看 status, 避免重复写 code_mails
  if (row.codeMailId || row.status === "extracted") {
    return c.json({ error: "This mail already has an extracted entry" }, 409);
  }

  const result = await runExtraction(c.env, {
    rawId: row.id,
    fromAddr: row.fromAddr,
    toAddr: row.toAddr,
    messageId: row.messageId,
    rawEmail: row.raw,
  });

  return c.json(result);
});

export default rawMails;
