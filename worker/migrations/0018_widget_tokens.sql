-- Android 桌面小工具的唯讀金鑰：每個聊天室最多一把，只存 SHA-256（原文只在產生時顯示一次）
CREATE TABLE IF NOT EXISTS widget_tokens (
  chat_id    TEXT PRIMARY KEY,
  token_hash TEXT    NOT NULL UNIQUE,
  user_id    TEXT    NOT NULL,       -- 產生的人（管理者）；每次讀取都確認這個人還能看這個聊天室
  created_at INTEGER NOT NULL
);
