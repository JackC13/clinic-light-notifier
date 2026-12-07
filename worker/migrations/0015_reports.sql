-- 回報：家人用「回報 xxx」送來的，以及機器人自己偵測到的錯誤（同一種錯誤每小時最多一筆）
CREATE TABLE IF NOT EXISTS reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,       -- user 或錯誤種類（push / reply / ai / capture / voice / command / webhook / tick / ntuh）
  message    TEXT NOT NULL,
  chat       TEXT,                -- 遮蔽後的聊天室 ID（只留頭尾）
  sender     TEXT,                -- 回報人的顯示名稱
  recent     TEXT,                -- 當時聊天室最近幾筆紀錄
  version    TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_created ON reports (created_at);
