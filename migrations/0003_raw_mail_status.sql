-- Migration number: 0003
-- 记录每封 raw_mail 的处理结果, 让 admin 能在前端看到被过滤 / LLM 失败的邮件。
--
-- status 取值:
--   pending      已入库, 正在处理 (长时间停在这里 = Worker 中途被杀)
--   promotional  isPromotionalEmail() 拦截, 未调用 LLM
--   no_code      LLM 判定没有验证码 / 链接 (codeExist = 0)
--   ai_failed    LLM 调用失败或返回无法解析
--   error        写 code_mails 或其他步骤抛异常
--   extracted    已写入 code_mails
--   NULL         迁移前的历史邮件, 当时没有记录处理结果
-- status_detail: 失败原因 / 补充说明, 可为空。

ALTER TABLE raw_mails ADD COLUMN status TEXT;
ALTER TABLE raw_mails ADD COLUMN status_detail TEXT;

-- 历史数据里已经有 code_mails 的标成 extracted, 其余保持 NULL (未知)
UPDATE raw_mails
SET status = 'extracted'
WHERE message_id IS NOT NULL
  AND message_id IN (SELECT message_id FROM code_mails WHERE message_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_raw_status_created ON raw_mails (status, created_at);
CREATE INDEX IF NOT EXISTS idx_raw_created ON raw_mails (created_at);
