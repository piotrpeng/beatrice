-- messages_fts 分词器从 porter unicode61 换成 trigram，并全量重建索引。
--
-- unicode61 把汉字归为字母类字符，一整串没有标点的中文因此是**一个** token：中文查询
-- 只有恰好被标点或换行完整框出来的片段才可能命中，句中片段（"以后"、"别再"）永远搜不到。
-- 拉丁字母与汉字同属字母类，「通过vpn隧道」同样是一个 token，"vpn" 也搜不到。
-- trigram 索引 3 字符滑动窗口，按子串匹配，没有词边界的书写系统一样查得动。
--
-- 代价：丢掉 porter 的英文词干还原；短于 3 字符的查询片段无法命中。
-- 触发器不涉及分词器，沿用 0093 建的三个，不重建。

DROP TABLE IF EXISTS messages_fts;
--> statement-breakpoint

CREATE VIRTUAL TABLE messages_fts USING fts5(
  message_id UNINDEXED,
  session_id UNINDEXED,
  role UNINDEXED,
  content,
  tokenize='trigram'
);
--> statement-breakpoint

DELETE FROM messages_fts_rows;
--> statement-breakpoint

INSERT INTO messages_fts_rows(message_id)
  SELECT id
  FROM messages
  WHERE rewind_at IS NULL
    AND role IN ('user', 'assistant', 'ask_user', 'plan_review')
  ORDER BY rowid;
--> statement-breakpoint

INSERT INTO messages_fts(rowid, message_id, session_id, role, content)
  SELECT r.fts_rowid, m.id, m.session_id, m.role, m.content
  FROM messages m
  JOIN messages_fts_rows r ON r.message_id = m.id;
