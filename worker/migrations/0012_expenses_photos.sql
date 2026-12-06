-- 花費紀錄（每個聊天室一本帳；金額以「分」存，32.5 元 = 3250）
CREATE TABLE IF NOT EXISTS expenses (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT    NOT NULL,
  user_id    TEXT,                 -- 付錢的人（記帳的人）
  cents      INTEGER NOT NULL,
  title      TEXT    NOT NULL,
  category   TEXT    NOT NULL,     -- food / transport / daily / medical / kids / other
  spent_on   TEXT    NOT NULL,     -- 花費日期 YYYY-MM-DD（台北時間）
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_expenses_chat_day ON expenses (chat_id, spent_on);

-- 聊天室設定（目前只有幣別；NULL = 只顯示 $）
CREATE TABLE IF NOT EXISTS chat_settings (
  chat_id  TEXT PRIMARY KEY,
  currency TEXT
);

-- 每天的照片 / 單據：圖片存在 KV（IMAGES），這裡只記 key；跟花費分開存
CREATE TABLE IF NOT EXISTS day_photos (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT    NOT NULL,
  day        TEXT    NOT NULL,     -- YYYY-MM-DD
  seq        INTEGER NOT NULL,     -- 那天的第幾張（刪掉後不重新編號）
  image_key  TEXT    NOT NULL,
  caption    TEXT,
  user_id    TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_day_photos_seq ON day_photos (chat_id, day, seq);
CREATE INDEX IF NOT EXISTS idx_day_photos_user ON day_photos (chat_id, user_id, id);

-- 說了「照片」之後，等這個人在期限內傳的照片（每張都收）
CREATE TABLE IF NOT EXISTS pending_day_photo (
  chat_id    TEXT    NOT NULL,
  user_id    TEXT    NOT NULL,
  day        TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
