-- 用邀請碼加入的聊天室（ALLOWED_CHAT_IDS 以外的授權名單）
CREATE TABLE IF NOT EXISTS invited_chats (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,   -- 「移除授權 n」的 n，移除後不重用
  chat_id  TEXT    NOT NULL UNIQUE,
  added_by TEXT,                                -- 輸入邀請碼的人（userId，LINE 沒給時為 NULL）
  added_at INTEGER NOT NULL,
  label    TEXT                                 -- 群組名稱 / 顯示名稱（拿得到才有）
);
